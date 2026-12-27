#!/usr/bin/env node
/**
 * nosana-quant-mcp — MCP server (stdio) that gives AI agents live crypto perp &
 * Polymarket data and lets them build, validate, submit and poll Nosana GPU jobs.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  hyperliquidPerps,
  polymarketMarkets,
  crossVenuePerp,
  buildResearchPrompt,
} from "./market.js";
import { buildJob, validateJob } from "./jobs.js";
import {
  listMarkets,
  pinJob,
  submitJob,
  getJob,
  stopJob,
  nosanaStatus,
} from "./nosana.js";

export const VERSION = "0.1.0";

const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});
const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }],
});
const wrap = (fn: (a: any) => Promise<unknown>) => async (a: any) => {
  try { return ok(await fn(a)); } catch (e) { return fail(e); }
};

const research = z.enum(["funding_regime", "polymarket_brief", "market_overview"]);

export function createServer() {
  const server = new McpServer({ name: "nosana-quant-mcp", version: VERSION });

  server.registerTool("hyperliquid_perp_snapshot", {
    title: "Hyperliquid perp snapshot",
    description: "Live Hyperliquid perpetual markets: mark/oracle price, 24h change, hourly funding (+APR), open interest (USD) and 24h notional volume. Source: POST https://api.hyperliquid.xyz/info metaAndAssetCtxs.",
    inputSchema: {
      coins: z.array(z.string()).optional().describe("Filter to these coins, e.g. ['BTC','ETH','SOL']"),
      limit: z.number().int().min(1).max(200).optional(),
      sort_by: z.enum(["volume", "openInterest", "fundingAbs"]).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async ({ coins, limit, sort_by }) => hyperliquidPerps({ coins, limit, sortBy: sort_by })));

  server.registerTool("polymarket_snapshot", {
    title: "Polymarket snapshot",
    description: "Live Polymarket markets (active, open) sorted by 24h volume: outcomes, implied prices, best bid/ask, spread, 1-day price change, volume and liquidity. Source: Polymarket Gamma API.",
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional(),
      query: z.string().optional().describe("Case-insensitive substring filter on question/slug"),
      order: z.enum(["volume24hr", "liquidity", "volume"]).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async ({ limit, query, order }) => polymarketMarkets({ limit, query, order })));

  server.registerTool("cross_venue_perp", {
    title: "Cross-venue perp comparison",
    description: "Live mark price, funding (normalised to APR) and open interest for one coin across Hyperliquid, Binance USD-M, Bybit Linear and OKX Swap, plus Hyperliquid predicted fundings.",
    inputSchema: { coin: z.string().optional().describe("Coin symbol, default BTC") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async ({ coin }) => crossVenuePerp(coin ?? "BTC")));

  server.registerTool("build_research_prompt", {
    title: "Build grounded research prompt",
    description: "Fetches live market data and returns a system+user prompt grounded only in that data, ready for GPU inference (Ollama / vLLM) on Nosana.",
    inputSchema: {
      kind: research,
      coins: z.array(z.string()).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      query: z.string().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async ({ kind, coins, limit, query }) => buildResearchPrompt(kind, { coins, limit, query })));

  server.registerTool("list_nosana_gpu_markets", {
    title: "List Nosana GPU markets",
    description: "Live Nosana GPU markets (address, slug, GPU name, PREMIUM/COMMUNITY, USD/hour, node count) and the NOS price. Source: https://api.nosana.com/markets/.",
    inputSchema: { type: z.enum(["PREMIUM", "COMMUNITY"]).optional() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async ({ type }) => listMarkets({ type })));

  server.registerTool("build_nosana_job", {
    title: "Build Nosana GPU job definition",
    description: "Generates a valid Nosana job definition (version 0.1, container ops) for a crypto/prediction-market research run. engine=python runs a data-only research container; engine=ollama or vllm runs an LLM server op in parallel with a Python research op that pulls live data and asks the model. serve=true builds a long-running inference endpoint instead. The result is validated with the official @nosana/kit validator.",
    inputSchema: {
      engine: z.enum(["python", "ollama", "vllm"]),
      research,
      coins: z.array(z.string()).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      query: z.string().optional(),
      model: z.string().optional().describe("Ollama tag (default qwen3.5:9b) or HF model for vLLM (default Qwen/Qwen3-8B)"),
      vram_mb: z.number().int().min(1024).optional(),
      serve: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async (a) => buildJob({
    engine: a.engine, research: a.research, coins: a.coins, limit: a.limit, query: a.query,
    model: a.model, vramMb: a.vram_mb, serve: a.serve,
  })));

  server.registerTool("validate_nosana_job", {
    title: "Validate Nosana job definition",
    description: "Validates a Nosana job definition with the official validateJobDefinition from @nosana/kit and adds GPU/VRAM/secret warnings.",
    inputSchema: { job: z.union([z.record(z.string(), z.any()), z.string()]).describe("Job definition object or JSON string") },
    annotations: { readOnlyHint: true },
  }, wrap(async ({ job }) => {
    let j: unknown = job;
    if (typeof job === "string") {
      try { j = JSON.parse(job); } catch (e) { return { valid: false, errors: [{ message: "Invalid JSON: " + String(e) }] }; }
    }
    return validateJob(j);
  }));

  server.registerTool("pin_nosana_job", {
    title: "Pin job definition to IPFS",
    description: "Validates and pins a job definition to IPFS using Nosana's IPFS client (required before POST /jobs/list). Does not spend credits.",
    inputSchema: { job: z.record(z.string(), z.any()) },
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, wrap(async ({ job }) => pinJob(job)));

  server.registerTool("submit_nosana_job", {
    title: "Submit Nosana GPU job",
    description: "Pins the job definition to IPFS and posts it to a Nosana GPU market. Uses NOSANA_API_KEY (credits, POST /jobs/list) or a Solana wallet (NOSANA_WALLET_KEYPAIR file / NOSANA_WALLET_BASE58) via @nosana/kit. Spends credits/NOS, so confirm_spend must be true.",
    inputSchema: {
      job: z.record(z.string(), z.any()),
      market: z.string().optional().describe("Market address or slug (e.g. nvidia-3090). Defaults to the NVIDIA 3090 market."),
      timeout_seconds: z.number().int().min(1).optional().describe("Default 3600. Credit-paid jobs require >= 3600."),
      confirm_spend: z.boolean().describe("Must be true to actually post and spend."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, wrap(async (a) => submitJob({ job: a.job, market: a.market, timeoutSeconds: a.timeout_seconds, confirmSpend: a.confirm_spend })));

  server.registerTool("get_nosana_job", {
    title: "Get Nosana job status",
    description: "Reads a Nosana job by address from GET /jobs/{address}: state (QUEUED/RUNNING/COMPLETED/STOPPED), node, IPFS job/result hashes, timestamps and result when available.",
    inputSchema: { address: z.string() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async ({ address }) => getJob(address)));

  server.registerTool("stop_nosana_job", {
    title: "Stop Nosana job",
    description: "Stops a running credit-paid job via POST /jobs/{address}/stop (requires NOSANA_API_KEY).",
    inputSchema: { address: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, wrap(async ({ address }) => stopJob(address)));

  server.registerTool("nosana_status", {
    title: "Nosana configuration status",
    description: "Reports whether the server can submit jobs (API key or wallet configured), whether the Nosana API is reachable, and credit balance when an API key is set. Never returns secrets.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, wrap(async () => nosanaStatus()));

  return server;
}

async function main() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

const isEntry = process.argv[1] && /index\.(js|ts)$/.test(process.argv[1]);
if (isEntry && !process.argv.includes("--no-serve")) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
