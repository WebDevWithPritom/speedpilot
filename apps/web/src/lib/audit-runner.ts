import { prisma } from "@speedpilot/database";
import { TechStack } from "@speedpilot/shared";
import { PageSpeedClient } from "@speedpilot/pagespeed";
import { crawlAndInspectSEO } from "@speedpilot/seo-engine";
import { generateAIFixRecommendation, computeIssueSignature } from "@speedpilot/ai-engine";

const defaultPsiClient = new PageSpeedClient({ timeoutMs: 48_000 });

export interface CustomAuditKeys {
  googleKey?: string;
  aiKey?: string;
  aiProvider?: string;
  aiModel?: string;
  aiBaseUrl?: string;
}

export async function executeAuditAsync(
  executionId: string,
  jobId: string,
  url: string,
  device: "MOBILE" | "DESKTOP",
  customKeys?: CustomAuditKeys
): Promise<boolean> {
  const startTime = Date.now();
  // Atomically claim the execution so concurrent runners (background wave + batch calls) never audit it twice.
  const claimed = await prisma.auditExecution.updateMany({
    where: { id: executionId, status: "QUEUED" },
    data: { status: "AUDITING", errorMessage: null, claimedAt: new Date() },
  });
  if (claimed.count === 0) return false;
  try {

    const activeClient = customKeys?.googleKey
      ? new PageSpeedClient({ apiKey: customKeys.googleKey, timeoutMs: 48_000 })
      : defaultPsiClient;

    // Run PSI Audit and Technical SEO Crawl concurrently
    const [psiResult, crawlResult] = await Promise.all([
      activeClient.runAudit(url, device),
      crawlAndInspectSEO(url).catch(() => null),
    ]);

    const seoInspection = crawlResult?.inspection ?? null;
    const detectedStack: TechStack = crawlResult?.techDetection?.detectedStack ?? "UNKNOWN";

    await prisma.auditExecution.update({
      where: { id: executionId },
      data: { status: "ANALYZING_AI" },
    });

    // 1. Persist Lighthouse Lab Result (delete any existing if re-running)
    await prisma.lighthouseResult.deleteMany({ where: { auditExecutionId: executionId } });
    await prisma.lighthouseResult.create({
      data: {
        auditExecutionId: executionId,
        performanceScore: psiResult.scores.performance,
        accessibilityScore: psiResult.scores.accessibility,
        bestPracticesScore: psiResult.scores.bestPractices,
        seoScore: psiResult.scores.seo,
        agenticScore: psiResult.scores.agenticBrowsing ?? null,
        agenticRatio: psiResult.scores.agenticRatio ?? null,
        fcpMs: psiResult.labMetrics.fcpMs,
        lcpMs: psiResult.labMetrics.lcpMs,
        tbtMs: psiResult.labMetrics.tbtMs,
        cls: psiResult.labMetrics.cls,
        speedIndexMs: psiResult.labMetrics.speedIndexMs,
      },
    });

    // 2. Persist CrUX Field Result
    await prisma.crUXResult.deleteMany({ where: { auditExecutionId: executionId } });
    await prisma.crUXResult.create({
      data: {
        auditExecutionId: executionId,
        scope: psiResult.cruxFieldData.scope,
        lcpValueMs: psiResult.cruxFieldData.lcpValueMs,
        lcpCategory: psiResult.cruxFieldData.lcpCategory,
        inpValueMs: psiResult.cruxFieldData.inpValueMs,
        inpCategory: psiResult.cruxFieldData.inpCategory,
        clsValue: psiResult.cruxFieldData.clsValue,
        clsCategory: psiResult.cruxFieldData.clsCategory,
        collectionPeriod: psiResult.cruxFieldData.collectionPeriod,
      },
    });

    // 3. Persist SEO Result
    await prisma.sEOResult.deleteMany({ where: { auditExecutionId: executionId } });
    if (seoInspection) {
      const d = seoInspection.seoData;
      await prisma.sEOResult.create({
        data: {
          auditExecutionId: executionId,
          httpStatus: d.httpStatus,
          isHttps: d.isHttps,
          pageTitle: d.pageTitle,
          titleLength: d.titleLength,
          metaDescription: d.metaDescription,
          descriptionLength: d.descriptionLength,
          canonicalUrl: d.canonicalUrl,
          isCanonicalMatch: d.isCanonicalMatch,
          robotsDirectives: d.robotsDirectives,
          h1Count: d.h1Count,
          h1Text: d.h1Text,
          hasBrokenInternalLinks: d.hasBrokenInternalLinks,
          brokenLinksCount: d.brokenLinksCount,
          missingAltImagesCount: d.missingAltImagesCount,
          hasOpenGraph: d.hasOpenGraph,
          hasStructuredData: d.hasStructuredData,
        },
      });
    }

    // 4. Persist Issues & AI Recommendations
    await prisma.auditIssue.deleteMany({ where: { auditExecutionId: executionId } });

    const allIssuesToPersist: Array<{
      code: string;
      title: string;
      category: "PERFORMANCE" | "ACCESSIBILITY" | "BEST_PRACTICES" | "SEO" | "TECHNICAL_SEO";
      severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
      displayValue: string | undefined;
      evidenceDetails: any;
    }> = psiResult.issues.map((i) => ({
      code: i.code,
      title: i.title,
      category: i.category,
      severity: i.severity,
      displayValue: i.displayValue,
      evidenceDetails: i.evidenceItems,
    }));

    if (seoInspection && seoInspection.issues && seoInspection.issues.length > 0) {
      for (const seoIssue of seoInspection.issues) {
        allIssuesToPersist.push({
          code: seoIssue.code,
          title: seoIssue.title,
          category: "SEO",
          severity: seoIssue.severity,
          displayValue: seoIssue.displayValue,
          evidenceDetails: [{ url, explanation: seoIssue.evidence }],
        });
      }
    }

    if (allIssuesToPersist.length > 0) {
      await prisma.auditIssue.createMany({
        data: allIssuesToPersist.map((issue) => ({
          auditExecutionId: executionId,
          code: issue.code,
          title: issue.title,
          category: issue.category,
          severity: issue.severity,
          displayValue: issue.displayValue,
          evidenceDetails: issue.evidenceDetails,
        })),
      });
    }

    const createdIssues = await prisma.auditIssue.findMany({
      where: { auditExecutionId: executionId },
    });

    const sevRank: Record<string, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
    const aiSynthTasks = createdIssues
      .sort((a, b) => (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0))
      .slice(0, 3)
      .map((created) => {
        const found = allIssuesToPersist.find((raw) => raw.code === created.code);
        return {
          created,
          raw: found || {
            code: created.code,
            title: created.title,
            category: created.category as "PERFORMANCE" | "ACCESSIBILITY" | "BEST_PRACTICES" | "SEO" | "TECHNICAL_SEO",
            severity: created.severity as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
            displayValue: created.displayValue || undefined,
            evidenceDetails: created.evidenceDetails,
          },
        };
      });

    await Promise.allSettled(
      aiSynthTasks.map(async ({ created, raw }) => {
        try {
          const sig = computeIssueSignature(raw.code, detectedStack, raw.evidenceDetails?.[0]?.url);
          const cached = await prisma.aIRecommendation.findFirst({
            where: { signatureHash: sig },
          });

          if (cached) {
            await prisma.aIRecommendation.create({
              data: {
                auditIssueId: created.id,
                detectedStack: cached.detectedStack,
                explanationMarketer: cached.explanationMarketer,
                explanationDeveloper: cached.explanationDeveloper,
                explanationAgency: cached.explanationAgency,
                explanationSaaSTeam: cached.explanationSaaSTeam,
                remediationCodeSnippet: cached.remediationCodeSnippet,
                implementationSteps: cached.implementationSteps as any,
                verificationSteps: cached.verificationSteps as any,
                estimatedDifficulty: cached.estimatedDifficulty,
                estimatedImpact: cached.estimatedImpact,
                promptTokens: 0,
                completionTokens: 0,
                signatureHash: sig,
              },
            });
            return;
          }

          const ai = await generateAIFixRecommendation({
            targetUrl: url,
            techStack: detectedStack,
            subStacks: crawlResult?.techDetection?.subStacks,
            existingHints: crawlResult?.techDetection?.existingHints,
            responseHeaders: crawlResult?.techDetection?.responseHeaders,
            issue: {
              code: raw.code,
              title: raw.title,
              category: raw.category,
              severity: raw.severity,
              displayValue: raw.displayValue,
              score: 0.5,
              evidenceItems: raw.evidenceDetails,
            },
            apiKey: customKeys?.aiKey,
            provider: (customKeys?.aiProvider as any) || "AUTO",
            baseUrl: customKeys?.aiBaseUrl,
            model: customKeys?.aiModel,
          });

          await prisma.aIRecommendation.create({
            data: {
              auditIssueId: created.id,
              detectedStack: ai.recommendation.detectedStack,
              explanationMarketer: ai.recommendation.explanationMarketer,
              explanationDeveloper: ai.recommendation.explanationDeveloper,
              explanationAgency: ai.recommendation.explanationAgency,
              explanationSaaSTeam: ai.recommendation.explanationSaaSTeam,
              remediationCodeSnippet: ai.recommendation.remediationCodeSnippet,
              implementationSteps: ai.recommendation.implementationSteps,
              verificationSteps: ai.recommendation.verificationSteps,
              estimatedDifficulty: ai.recommendation.estimatedDifficulty,
              estimatedImpact: ai.recommendation.estimatedImpact,
              promptTokens: ai.promptTokens || 0,
              completionTokens: ai.completionTokens || 0,
              signatureHash: ai.signature,
            },
          });
        } catch {
          // Continue
        }
      })
    );

    const executionTimeMs = Date.now() - startTime;

    await prisma.auditExecution.update({
      where: { id: executionId },
      data: {
        status: "COMPLETED",
        errorMessage: null,
        executionTimeMs,
        completedAt: new Date(),
      },
    });

    const updatedJob = await prisma.auditJob.update({
      where: { id: jobId },
      data: { completedUrls: { increment: 1 } },
      include: { executions: { select: { status: true } } },
    });

    const allFinished = updatedJob.executions.every((e) => e.status === "COMPLETED" || e.status === "FAILED" || e.status === "CANCELLED");
    if (allFinished) {
      const anyFailed = updatedJob.executions.some((e) => e.status === "FAILED" || e.status === "CANCELLED");
      await prisma.auditJob.update({
        where: { id: jobId },
        data: {
          status: anyFailed ? "PARTIAL_FAILURE" : "COMPLETED",
          completedAt: new Date(),
        },
      });
    }

    return true;
  } catch (error: unknown) {
    await prisma.auditExecution.update({
      where: { id: executionId },
      data: {
        status: "FAILED",
        errorMessage: (error as Error).message || "Audit failed",
        completedAt: new Date(),
      },
    });

    const updatedJob = await prisma.auditJob.update({
      where: { id: jobId },
      data: { failedUrls: { increment: 1 } },
      include: { executions: { select: { status: true } } },
    });

    const allFinished = updatedJob.executions.every(
      (e) => e.status === "COMPLETED" || e.status === "FAILED" || e.status === "CANCELLED"
    );

    if (allFinished) {
      const anyCompleted = updatedJob.executions.some((e) => e.status === "COMPLETED");
      await prisma.auditJob.update({
        where: { id: jobId },
        data: {
          status: anyCompleted ? "PARTIAL_FAILURE" : "FAILED",
          completedAt: new Date(),
        },
      });
    }

    return false;
  }
}

