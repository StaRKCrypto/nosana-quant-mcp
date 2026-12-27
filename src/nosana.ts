/**
 * Nosana network client.
 *
 * Verified against the official Nosana API (https://api.nosana.com/api/openapi.json,
 * https://learn.nosana.com/api/jobs.html) on 2026-12-27:
 *   - Base URL: https://api.nosana.com, auth: "Authorization: Bearer nos_..." (API key)
 *   - Job definitions must be pinned to IPFS first (Nosana's SDK pins via its IPFS client)
 *   - POST /jobs/list        { ipfsHash, market, timeout?, node? }  -> { tx, job, run, credits }
 *                            credit-paid jobs must use timeout >= 3600 s
 *   - GET  /jobs/{address}   public job account + jobDefinition + jobResult
 *   - POST /jobs/{address}/stop
 *   - GET  /markets/         public GPU markets
 *   - GET  /credits/balance  (auth)
 * Wallet posting (no API key) uses @nosana/kit: pin -> jobs.list instruction -> sign & send.
 */
import {
  createNosanaClient,
  createIpfsClient,
  loadWalletFromFile,
  createWalletFromBase58,
  JobState,
} from "@nosana/kit";
import { validateJob } from "./jobs.js";

export const NOSANA_API = process.env.NOSANA_API_BASE || "https://api.nosana.com";
export const IPFS_GATEWAY = "https://nosana.mypinata.cloud/ipfs/";

export function authMode(): "api_key" | "wallet_file" | "wallet_base58" | "none" {
  if (process.env.NOSANA_API_KEY) return "api_key";
  if (process.env.NOSANA_WALLET_KEYPAIR) return "wallet_file";
  if (process.env.NOSANA_WALLET_BASE58) return "wallet_base58";
  return "none";
}

async function nosanaFetch(path: string, init: RequestInit & { auth?: boolean } = {}) {
  const headers: Record<string, string> = { accept: "application/json", ...(init.headers as any) };
  if (init.auth) {
    const key = process.env.NOSANA_API_KEY;
    if (!key) throw new Error("NOSANA_API_KEY is not set");
    headers.authorization = `Bearer ${key}`;
  }
  const res = await fetch(NOSANA_API + path, { ...init, headers, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) {
    const msg = typeof body === "object" ? JSON.stringify(body) : String(body);
    throw new Error(`Nosana API ${init.method ?? "GET"} ${path} -> HTTP ${res.status}: ${msg.slice(0, 500)}`);
  }
  return body;
}

export async function listMarkets(opts: { type?: "PREMIUM" | "COMMUNITY" } = {}) {
  const q = opts.type ? `?type=${opts.type}` : "";
  const [markets, nos] = await Promise.all([
    nosanaFetch(`/markets/${q}`),
    nosanaFetch("/markets/price").catch(() => null),
  ]);
  const rows = (markets as any[]).map((m) => ({
    address: m.address,
    slug: m.slug,
    name: m.name,
    type: m.type,
    usdPerHour: m.usd_reward_per_hour,
    nosJobPricePerSecond: m.nos_job_price_per_second,
    nodes: Array.isArray(m.nodes) ? m.nodes.length : null,
    explorer: `https://explore.nosana.com/markets/${m.address}`,
  })).sort((a, b) => (a.usdPerHour ?? 1e9) - (b.usdPerHour ?? 1e9));
  return {
    source: "https://api.nosana.com/markets/",
    fetchedAt: new Date().toISOString(),
    nosPriceUsd: nos?.price ?? null,
    count: rows.length,
    markets: rows,
  };
}

export async function resolveMarket(market?: string): Promise<string> {
  if (market && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(market)) return market;
  const { markets } = await listMarkets();
  if (market) {
    const m = markets.find((x) => x.slug === market || x.name.toLowerCase() === market.toLowerCase());
    if (!m) throw new Error(`Unknown Nosana market "${market}". Use list_nosana_gpu_markets.`);
    return m.address;
  }
  const d = markets.find((x) => x.slug === "nvidia-3090") ?? markets.find((x) => /3090/.test(x.slug));
  if (!d) throw new Error("Could not resolve a default market");
  return d.address;
}

export async function pinJob(job: unknown) {
  const v = validateJob(job);
  if (!v.valid) return { pinned: false, validation: v };
  const ipfs = createIpfsClient();
  const ipfsHash = await ipfs.pin(job as object);
  return { pinned: true, ipfsHash, ipfsUrl: IPFS_GATEWAY + ipfsHash, validation: v };
}

export async function getJob(address: string) {
  const job = await nosanaFetch(`/jobs/${encodeURIComponent(address)}`);
  const stateName = typeof job.state === "number" ? (JobState as any)[job.state] ?? String(job.state) : job.state;
  let result: unknown = job.jobResult ?? null;
  if (!result && job.ipfsResult) {
    try {
      const r = await fetch(IPFS_GATEWAY + job.ipfsResult, { signal: AbortSignal.timeout(20_000) });
      if (r.ok) result = await r.json().catch(() => null);
    } catch { /* result not retrievable yet */ }
  }
  return {
    address: job.address ?? address,
    state: job.state,
    stateName,
    jobStatus: job.jobStatus ?? null,
    market: job.market,
    node: job.node,
    ipfsJob: job.ipfsJob,
    ipfsResult: job.ipfsResult,
    timeStart: job.timeStart ? new Date(job.timeStart * 1000).toISOString() : null,
    timeEnd: job.timeEnd ? new Date(job.timeEnd * 1000).toISOString() : null,
    timeoutSeconds: job.timeout,
    jobDefinition: job.jobDefinition ?? null,
    jobResult: result,
    explorer: `https://explore.nosana.com/jobs/${address}`,
    raw: job,
  };
}

export interface SubmitOptions {
  job: unknown;
  market?: string;
  timeoutSeconds?: number;
  /** Must be true. Posting spends Nosana credits / NOS. */
  confirmSpend: boolean;
}

export async function submitJob(o: SubmitOptions) {
  const v = validateJob(o.job);
  if (!v.valid) return { submitted: false, reason: "Job definition failed official validation", validation: v };
  if (!o.confirmSpend) {
    return { submitted: false, reason: "confirm_spend must be true: posting a job spends Nosana credits or NOS.", validation: v };
  }
  const mode = authMode();
  if (mode === "none") {
    return {
      submitted: false,
      reason: "No Nosana credentials configured. Set NOSANA_API_KEY (credits) or NOSANA_WALLET_KEYPAIR / NOSANA_WALLET_BASE58 (Solana wallet).",
      validation: v,
    };
  }
  const market = await resolveMarket(o.market);
  const timeout = Math.max(o.timeoutSeconds ?? 3600, mode === "api_key" ? 3600 : 1);
  const pinned = await pinJob(o.job);
  if (!pinned.pinned) return { submitted: false, reason: "pin failed", validation: v };
  const ipfsHash = pinned.ipfsHash!;

  if (mode === "api_key") {
    const r = await nosanaFetch("/jobs/list", {
      method: "POST",
      auth: true,
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ ipfsHash, market, timeout }),
    });
    return {
      submitted: true,
      via: "Nosana API credits (POST /jobs/list)",
      job: r.job,
      tx: r.tx,
      run: r.run,
      credits: r.credits,
      market,
      timeoutSeconds: timeout,
      ipfsHash,
      ipfsUrl: IPFS_GATEWAY + ipfsHash,
      explorer: `https://explore.nosana.com/jobs/${r.job}`,
    };
  }

  const client = createNosanaClient("mainnet");
  client.wallet =
    mode === "wallet_file"
      ? await loadWalletFromFile(process.env.NOSANA_WALLET_KEYPAIR)
      : await createWalletFromBase58(process.env.NOSANA_WALLET_BASE58!);
  const ix: any = await client.jobs.list({ market: market as any, timeout, ipfsHash });
  // The freshly generated job account is a writable signer and is the first account of the list instruction.
  const jobAddress: string | undefined = ix.accounts?.find((a: any) => a.role === 3)?.address;
  const signature = await client.solana.buildSignAndSend(ix);
  return {
    submitted: true,
    via: "Solana wallet via @nosana/kit (jobs program list instruction)",
    job: jobAddress ?? null,
    tx: signature,
    wallet: client.wallet?.address,
    market,
    timeoutSeconds: timeout,
    ipfsHash,
    ipfsUrl: IPFS_GATEWAY + ipfsHash,
    explorer: jobAddress ? `https://explore.nosana.com/jobs/${jobAddress}` : null,
  };
}

export async function stopJob(address: string) {
  if (authMode() !== "api_key") throw new Error("Stopping via API requires NOSANA_API_KEY");
  return nosanaFetch(`/jobs/${encodeURIComponent(address)}/stop`, {
    method: "POST",
    auth: true,
    headers: { "idempotency-key": crypto.randomUUID() },
  });
}

export async function creditsBalance() {
  return nosanaFetch("/credits/balance", { auth: true });
}

export async function nosanaStatus() {
  const mode = authMode();
  let marketsReachable = false;
  let marketCount = 0;
  try {
    const m = await listMarkets();
    marketsReachable = true;
    marketCount = m.count;
  } catch { /* ignore */ }
  let credits: unknown = null;
  if (mode === "api_key") {
    try { credits = await creditsBalance(); } catch (e) { credits = { error: e instanceof Error ? e.message : String(e) }; }
  }
  return {
    apiBase: NOSANA_API,
    authMode: mode,
    canSubmit: mode !== "none",
    marketsReachable,
    marketCount,
    credits,
    checkedAt: new Date().toISOString(),
  };
}
