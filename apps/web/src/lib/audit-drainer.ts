import { prisma } from "@speedpilot/database";

// Server-side chain that keeps draining an audit job without a browser tab:
// each hop is a background process-batch call that runs one batch, then starts the next hop.
export const DRAINER_LEASE_MS = 120_000;
const FORWARDED_HEADERS = [
  "cookie",
  "x-custom-google-key",
  "x-custom-ai-key",
  "x-custom-ai-provider",
  "x-custom-ai-model",
  "x-custom-ai-base-url",
];

export async function startDrainerHop(origin: string, jobId: string, src: Headers, hop: number) {
  const headers: Record<string, string> = { "x-drainer-hop": String(hop) };
  for (const h of FORWARDED_HEADERS) {
    const v = src.get(h);
    if (v) headers[h] = v;
  }
  try {
    // The hop replies 202 immediately and runs its batch in after(), so this returns fast.
    const res = await fetch(`${origin}/api/v1/audits/${jobId}/process-batch?background=1`, {
      method: "POST",
      headers,
      cache: "no-store",
    });
    if (!res.ok) console.error(`Drainer hop ${hop} for ${jobId} rejected: ${res.status}`);
  } catch (err) {
    console.error(`Drainer hop ${hop} for ${jobId} failed to start:`, err);
  }
}

// Starts a chain only if none holds the lease, so page loads and resumes never stack up chains.
export async function ensureDrainer(origin: string, jobId: string, src: Headers) {
  const claimed = await prisma.auditJob.updateMany({
    where: {
      id: jobId,
      OR: [{ drainerAt: null }, { drainerAt: { lt: new Date(Date.now() - DRAINER_LEASE_MS) } }],
    },
    data: { drainerAt: new Date() },
  });
  if (claimed.count === 1) await startDrainerHop(origin, jobId, src, 1);
}
