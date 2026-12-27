#!/usr/bin/env node
/** Small CLI for humans/CI: node dist/cli.js <command> [json-args] */
import { hyperliquidPerps, polymarketMarkets, crossVenuePerp, buildResearchPrompt } from "./market.js";
import { buildJob, validateJob } from "./jobs.js";
import { listMarkets, pinJob, submitJob, getJob, nosanaStatus } from "./nosana.js";

const [cmd, raw] = process.argv.slice(2);
const args = raw ? JSON.parse(raw) : {};
const cmds: Record<string, () => Promise<unknown>> = {
  hyperliquid: () => hyperliquidPerps(args),
  polymarket: () => polymarketMarkets(args),
  cross: () => crossVenuePerp(args.coin),
  prompt: () => buildResearchPrompt(args.kind ?? "market_overview", args),
  markets: () => listMarkets(args),
  build: () => buildJob({ engine: "python", research: "market_overview", ...args }),
  validate: () => Promise.resolve(validateJob(args.job ?? args)),
  pin: () => pinJob(args.job ?? args),
  submit: () => submitJob({ job: args.job, market: args.market, timeoutSeconds: args.timeout_seconds, confirmSpend: !!args.confirm_spend }),
  job: () => getJob(args.address),
  status: () => nosanaStatus(),
};
if (!cmd || !cmds[cmd]) {
  console.error("Usage: nosana-quant <" + Object.keys(cmds).join("|") + "> ['{json args}']");
  process.exit(2);
}
cmds[cmd]().then((r) => console.log(JSON.stringify(r, null, 2))).catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
