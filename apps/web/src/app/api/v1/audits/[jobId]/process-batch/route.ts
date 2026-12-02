import { NextRequest, NextResponse, after } from "next/server";
import { prisma } from "@speedpilot/database";
import { getOrCreateDefaultWorkspace } from "@/lib/db";
import { executeAuditAsync, CustomAuditKeys } from "@/lib/audit-runner";
import { ensureDrainer, startDrainerHop } from "@/lib/audit-drainer";

export const maxDuration = 60;

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const { jobId } = await params;
    const workspace = await getOrCreateDefaultWorkspace();

    const job = await prisma.auditJob.findFirst({
      where: { id: jobId, workspaceId: workspace.id },
      select: { id: true, totalUrls: true },
    });

    if (!job) {
      return NextResponse.json({ error: "Audit job not found" }, { status: 404 });
    }

    const customKeys: CustomAuditKeys = {
      googleKey: req.headers.get("x-custom-google-key") || undefined,
      aiKey: req.headers.get("x-custom-ai-key") || undefined,
      aiProvider: req.headers.get("x-custom-ai-provider") || undefined,
      aiModel: req.headers.get("x-custom-ai-model") || undefined,
      aiBaseUrl: req.headers.get("x-custom-ai-base-url") || undefined,
    };
    const origin = req.nextUrl.origin;
    const fwdHeaders = new Headers(req.headers);

    // Background hop of the server-side chain: reply now, run one batch in after(), then start the next hop.
    if (req.nextUrl.searchParams.get("background") === "1") {
      const hop = Number(req.headers.get("x-drainer-hop")) || 1;
      after(async () => {
       try {
        await prisma.auditJob.update({ where: { id: job.id }, data: { drainerAt: new Date() } });
        let finished = false;
        try {
          finished = (await runBatch(job, customKeys)).isAllFinished;
        } catch (err) {
          console.error(`Drainer hop ${hop} for ${job.id} errored:`, err);
          await new Promise((r) => setTimeout(r, 5000));
        }
        if (finished || hop >= MAX_HOPS) {
          await prisma.auditJob.update({ where: { id: job.id }, data: { drainerAt: null } });
          return;
        }
        await prisma.auditJob.update({ where: { id: job.id }, data: { drainerAt: new Date() } });
        await startDrainerHop(origin, job.id, fwdHeaders, hop + 1);
       } catch (err) {
        console.error(`Drainer hop ${hop} for ${job.id} stopped:`, err); // lease expires; next page load or resume restarts it
       }
      });
      return NextResponse.json({ data: { started: true } }, { status: 202 });
    }

    const data = await runBatch(job, customKeys);
    // Make sure a server-side chain is running (no-op if one holds the lease) so closing the tab doesn't stop the audit.
    if (!data.isAllFinished) after(() => ensureDrainer(origin, job.id, fwdHeaders));
    return NextResponse.json({ data });
  } catch (error: unknown) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

const MAX_HOPS = 1500;

async function runBatch(job: { id: string; totalUrls: number }, customKeys: CustomAuditKeys) {
    const jobId = job.id;
    const BATCH_SIZE = 6;

    // Executions paused by the results-page watchdog are resumable work.
    await prisma.auditExecution.updateMany({
      where: { auditJobId: job.id, status: "PAUSED" },
      data: { status: "QUEUED", errorMessage: null },
    });

    // 1. Fetch existing queued executions
    let queuedExecutions = await prisma.auditExecution.findMany({
      where: {
        auditJobId: job.id,
        status: "QUEUED",
      },
      take: BATCH_SIZE,
      select: { id: true, url: true, device: true },
    });

    // 2. Nothing QUEUED: recover orphaned in-flight runs (claimed > 2 min ago — functions die at 60s),
    //    otherwise wait briefly for live runs from another worker instead of declaring the job finished.
    const IN_FLIGHT = ["AUDITING", "FETCHING", "ANALYZING_AI"];
    const waitDeadline = Date.now() + 15_000;
    let liveInFlight = 0;
    while (queuedExecutions.length === 0) {
      const recovered = await prisma.auditExecution.updateMany({
        where: {
          auditJobId: job.id,
          status: { in: IN_FLIGHT },
          OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(Date.now() - 120_000) } }],
        },
        data: { status: "QUEUED", errorMessage: null },
      });
      if (recovered.count === 0) {
        liveInFlight = await prisma.auditExecution.count({
          where: { auditJobId: job.id, status: { in: IN_FLIGHT } },
        });
        if (liveInFlight === 0 || Date.now() > waitDeadline) break;
        await new Promise((r) => setTimeout(r, 3000));
      }
      queuedExecutions = await prisma.auditExecution.findMany({
        where: { auditJobId: job.id, status: "QUEUED" },
        take: BATCH_SIZE,
        select: { id: true, url: true, device: true },
      });
    }

    // Still running elsewhere after waiting — report progress without finalising the job.
    if (queuedExecutions.length === 0 && liveInFlight > 0) {
      const refreshed = await prisma.auditJob.findUnique({
        where: { id: job.id },
        select: { completedUrls: true, totalUrls: true },
      });
      return {
          batchProcessed: 0,
          remainingQueued: liveInFlight,
          totalCompleted: refreshed?.completedUrls ?? 0,
          totalUrls: refreshed?.totalUrls ?? job.totalUrls,
          isAllFinished: false,
          status: "PROCESSING",
      };
    }

    // 3. If there are still 0 executions, then every execution in the job is finished (COMPLETED or FAILED)
    if (queuedExecutions.length === 0) {
      const allExecutions = await prisma.auditExecution.findMany({
        where: { auditJobId: job.id },
        select: { status: true },
      });

      const completedCount = allExecutions.filter((e) => e.status === "COMPLETED").length;
      const failedCount = allExecutions.filter((e) => e.status === "FAILED").length;
      const finalStatus = failedCount > 0
        ? (completedCount > 0 ? "PARTIAL_FAILURE" : "FAILED")
        : "COMPLETED";

      await prisma.auditJob.update({
        where: { id: job.id },
        data: {
          status: finalStatus,
          completedAt: new Date(),
          completedUrls: completedCount,
          failedUrls: failedCount,
        },
      });

      return {
          batchProcessed: 0,
          remainingQueued: 0,
          totalCompleted: completedCount,
          totalUrls: job.totalUrls,
          isAllFinished: true,
          status: finalStatus,
          message: failedCount > 0
            ? `Audit finished: ${completedCount} completed, ${failedCount} failed.`
            : "All audit executions have completed.",
      };
    }

    // Keep job in PROCESSING state and update startedAt
    await prisma.auditJob.update({
      where: { id: job.id },
      data: {
        status: "PROCESSING",
        startedAt: new Date(),
      },
    });

    // Run batch with controlled concurrency (6 parallel workers for rapid micro-batches)
    const CONCURRENCY = 6;
    const targetJobId = jobId;
    let index = 0;
    async function worker() {
      while (index < queuedExecutions.length) {
        const item = queuedExecutions[index++];
        if (!item) break;
        try {
          await executeAuditAsync(
            item.id,
            targetJobId,
            item.url,
            item.device as "MOBILE" | "DESKTOP",
            customKeys
          );
        } catch (err) {
          console.error(`Batch worker error for ${item.url}:`, err);
        }
      }
    }

    const workers = Array.from(
      { length: Math.min(CONCURRENCY, queuedExecutions.length) },
      () => worker()
    );
    await Promise.all(workers);

    // Refresh remaining pending executions (queued, in-flight, or paused)
    const remainingPending = await prisma.auditExecution.count({
      where: {
        auditJobId: job.id,
        status: { in: ["QUEUED", "AUDITING", "FETCHING", "PAUSED"] },
      },
    });

    const refreshedJob = await prisma.auditJob.findUnique({
      where: { id: job.id },
      select: { completedUrls: true, failedUrls: true, totalUrls: true, status: true },
    });

    const isAllFinished = remainingPending === 0;
    let finalJobStatus = refreshedJob?.status ?? "PROCESSING";

    if (isAllFinished) {
      const failedCount = refreshedJob?.failedUrls ?? 0;
      const completedCount = refreshedJob?.completedUrls ?? 0;
      finalJobStatus = failedCount > 0 ? (completedCount > 0 ? "PARTIAL_FAILURE" : "FAILED") : "COMPLETED";

      await prisma.auditJob.update({
        where: { id: job.id },
        data: { status: finalJobStatus, completedAt: new Date() },
      });
    }

    return {
        batchProcessed: queuedExecutions.length,
        remainingQueued: remainingPending,
        totalCompleted: refreshedJob?.completedUrls ?? 0,
        totalUrls: refreshedJob?.totalUrls ?? 0,
        isAllFinished,
        status: isAllFinished ? finalJobStatus : "PROCESSING",
    };
}
