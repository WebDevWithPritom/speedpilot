import { NextRequest, NextResponse, after } from "next/server";
import { prisma } from "@speedpilot/database";

export const maxDuration = 60;
import { TriggerAuditSchema, validateAndNormalizeUrl } from "@speedpilot/shared";
import { getOrCreateDefaultWorkspace } from "@/lib/db";
import { getWorkspaceTier } from "@/lib/subscription";
import { executeAuditAsync } from "@/lib/audit-runner";

export async function GET() {
  try {
    const workspace = await getOrCreateDefaultWorkspace();
    const jobs = await prisma.auditJob.findMany({
      where: { workspaceId: workspace.id },
      orderBy: { createdAt: "desc" },
      take: 20,
      include: {
        project: { select: { name: true, primaryDomain: true } },
        executions: {
          select: {
            id: true,
            url: true,
            device: true,
            status: true,
            lighthouse: {
              select: { performanceScore: true, seoScore: true },
            },
          },
        },
      },
    });

    return NextResponse.json({ data: jobs });
  } catch (error: unknown) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = TriggerAuditSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || "Validation failed", details: parsed.error.format() }, { status: 400 });
    }

    const { projectId, deviceMode, urls } = parsed.data;
    const workspace = await getOrCreateDefaultWorkspace();

    const project = await prisma.project.findFirst({
      where: { id: projectId, workspaceId: workspace.id },
    });

    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    // Deduplicate and normalize URLs
    const normalizedList: string[] = [];
    const seen = new Set<string>();

    for (const raw of urls) {
      const res = validateAndNormalizeUrl(raw);
      if (res.isValid && res.normalizedUrl && !seen.has(res.normalizedUrl)) {
        seen.add(res.normalizedUrl);
        normalizedList.push(res.normalizedUrl);
      }
    }

    const dbTier = await getWorkspaceTier(workspace.id);
    const userTier = dbTier !== "FREE" ? dbTier : (req.headers.get("x-user-tier") || "FREE");
    const customGoogleKey = req.headers.get("x-custom-google-key") || undefined;
    const customAiKey = req.headers.get("x-custom-ai-key") || undefined;
    const customAiProvider = req.headers.get("x-custom-ai-provider") || undefined;
    const customAiModel = req.headers.get("x-custom-ai-model") || undefined;
    const customAiBaseUrl = req.headers.get("x-custom-ai-base-url") || undefined;

    if (normalizedList.length === 0) {
      return NextResponse.json({ error: "No valid URLs provided" }, { status: 400 });
    }

    // Tier enforcement:
    // If the server has a platform key configured or user provides their own, allow large bulk audits
    const hasPlatformKey = Boolean(process.env.GOOGLE_PAGESPEED_API_KEY);
    if (!hasPlatformKey && userTier === "FREE" && !customGoogleKey && normalizedList.length > 5) {
      return NextResponse.json(
        {
          error: "Free community tier without API keys is limited to 5 URLs per bulk audit. Add your own free Google PageSpeed API key in Settings or upgrade to Pro for unlimited bulk audits.",
          code: "TIER_LIMIT_REACHED",
          upgradeRequired: true,
          limit: 5,
          requested: normalizedList.length,
        },
        { status: 403 }
      );
    }

    const devicesToRun: Array<"MOBILE" | "DESKTOP"> =
      deviceMode === "BOTH" ? ["MOBILE", "DESKTOP"] : [deviceMode as "MOBILE" | "DESKTOP"];

    const totalExecutionsCount = normalizedList.length * devicesToRun.length;

    // The results page loads every execution in one response (~1 KB each; Vercel caps responses at 4.5 MB).
    const MAX_EXECUTIONS_PER_JOB = 2000;
    if (totalExecutionsCount > MAX_EXECUTIONS_PER_JOB) {
      return NextResponse.json(
        {
          error: `This audit would run ${totalExecutionsCount} page tests (${normalizedList.length} URLs × ${devicesToRun.length} device${devicesToRun.length > 1 ? "s" : ""}). The limit is ${MAX_EXECUTIONS_PER_JOB} per audit: choose Mobile or Desktop only, or split the URLs into several audits.`,
        },
        { status: 400 }
      );
    }

    // Create AuditJob container
    const auditJob = await prisma.auditJob.create({
      data: {
        projectId: project.id,
        workspaceId: project.workspaceId,
        deviceMode,
        status: "PROCESSING",
        totalUrls: totalExecutionsCount,
        startedAt: new Date(),
      },
    });

    // Create ProjectURLs and AuditExecutions
    // Bulk-insert in chunks (thousands of URLs would time out as one-by-one writes)
    const CHUNK = 1000;
    for (let i = 0; i < normalizedList.length; i += CHUNK) {
      await prisma.projectURL.createMany({
        data: normalizedList.slice(i, i + CHUNK).map((url) => ({ projectId: project.id, url, normalizedUrl: url })),
        skipDuplicates: true,
      });
    }
    const urlIdByNormalized = new Map<string, string>();
    for (let i = 0; i < normalizedList.length; i += CHUNK) {
      const rows = await prisma.projectURL.findMany({
        where: { projectId: project.id, normalizedUrl: { in: normalizedList.slice(i, i + CHUNK) } },
        select: { id: true, normalizedUrl: true },
      });
      for (const r of rows) urlIdByNormalized.set(r.normalizedUrl, r.id);
    }

    const executionTasks: Array<{ executionId: string; url: string; device: "MOBILE" | "DESKTOP" }> = [];
    for (const url of normalizedList) {
      for (const device of devicesToRun) {
        executionTasks.push({ executionId: crypto.randomUUID(), url, device });
      }
    }
    for (let i = 0; i < executionTasks.length; i += CHUNK) {
      await prisma.auditExecution.createMany({
        data: executionTasks.slice(i, i + CHUNK).map((t) => ({
          id: t.executionId,
          auditJobId: auditJob.id,
          projectUrlId: urlIdByNormalized.get(t.url)!,
          url: t.url,
          device: t.device,
          status: "QUEUED",
        })),
      });
    }

    // Kick off one parallel wave in the background (after() keeps the function alive past the 202).
    // Only one wave so it finishes inside maxDuration; the results page's process-batch calls drain the rest.
    const CONCURRENCY_LIMIT = 8;
    const firstWave = executionTasks.slice(0, CONCURRENCY_LIMIT);
    after(async () => {
      try {
        let taskIndex = 0;
        async function runWorker() {
          while (taskIndex < firstWave.length) {
            const currentTask = firstWave[taskIndex++];
            if (!currentTask) break;
            try {
              await executeAuditAsync(
                currentTask.executionId,
                auditJob.id,
                currentTask.url,
                currentTask.device,
                {
                  googleKey: customGoogleKey,
                  aiKey: customAiKey,
                  aiProvider: customAiProvider,
                  aiModel: customAiModel,
                  aiBaseUrl: customAiBaseUrl,
                }
              );
            } catch (e) {
              console.error(`Audit error for ${currentTask.url}:`, e);
            }
            // Ultra-brief pacing delay (50ms) between tasks to maximize throughput
            await new Promise((r) => setTimeout(r, 50));
          }
        }

        const workers = Array.from(
          { length: firstWave.length },
          () => runWorker()
        );
        await Promise.all(workers);
      } catch (err) {
        console.error("Background audit runner error:", err);
      }
    });

    return NextResponse.json(
      {
        jobId: auditJob.id,
        status: "PROCESSING",
        totalExecutions: totalExecutionsCount,
        message: `Successfully initiated audit for ${normalizedList.length} URL(s) on ${devicesToRun.join(" & ")}.`,
      },
      { status: 202 }
    );
  } catch (error: unknown) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
