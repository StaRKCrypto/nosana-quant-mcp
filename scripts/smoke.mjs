// End-to-end MCP smoke test over stdio against live public APIs.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...process.env, NOSANA_API_KEY: "" } });
const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(transport);
const tools = await client.listTools();
console.log("tools:", tools.tools.map((t) => t.name).join(", "));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const txt = r.content?.[0]?.text ?? "";
  let j; try { j = JSON.parse(txt); } catch { j = txt; }
  return { isError: r.isError, j };
};
let failures = 0;
const check = (label, cond, info) => { console.log((cond ? "PASS " : "FAIL ") + label + (info ? " :: " + info : "")); if (!cond) failures++; };

let r = await call("hyperliquid_perp_snapshot", { coins: ["BTC", "ETH"] });
check("hyperliquid_perp_snapshot", !r.isError && r.j.rows?.length === 2 && r.j.rows[0].markPx > 0, "BTC mark " + r.j.rows?.[0]?.markPx);
r = await call("polymarket_snapshot", { limit: 3 });
check("polymarket_snapshot", !r.isError && r.j.rows?.length === 3, r.j.rows?.[0]?.question);
r = await call("cross_venue_perp", { coin: "SOL" });
check("cross_venue_perp", !r.isError && r.j.venues?.length === 4, r.j.venues?.map((v) => v.venue + ":" + v.fundingRate).join(" "));
r = await call("build_research_prompt", { kind: "market_overview" });
check("build_research_prompt", !r.isError && r.j.user?.includes("DATA (fetched live"), "prompt chars " + r.j.user?.length);
r = await call("list_nosana_gpu_markets", {});
check("list_nosana_gpu_markets", !r.isError && r.j.count > 0, r.j.count + " markets, NOS $" + r.j.nosPriceUsd);
let built;
for (const engine of ["python", "ollama", "vllm"]) {
  r = await call("build_nosana_job", { engine, research: "funding_regime" });
  check("build_nosana_job " + engine, !r.isError && r.j.validation?.valid === true);
  if (engine === "ollama") built = r.j.job;
}
r = await call("validate_nosana_job", { job: built });
check("validate_nosana_job (valid)", r.j.valid === true);
r = await call("validate_nosana_job", { job: { version: "0.1", ops: [{ type: "container/run", id: "x", args: {} }] } });
check("validate_nosana_job (invalid rejected)", r.j.valid === false, JSON.stringify(r.j.errors?.[0]?.path));
r = await call("validate_nosana_job", { job: "{not json" });
check("validate_nosana_job (bad JSON rejected)", r.j.valid === false);
r = await call("submit_nosana_job", { job: built, confirm_spend: false });
check("submit_nosana_job refuses without confirm_spend", r.j.submitted === false, r.j.reason);
r = await call("submit_nosana_job", { job: built, confirm_spend: true });
check("submit_nosana_job refuses without credentials", r.j.submitted === false, r.j.reason);
r = await call("nosana_status", {});
check("nosana_status", r.j.marketsReachable === true, "authMode=" + r.j.authMode);
await client.close();
console.log(failures ? failures + " failure(s)" : "all checks passed");
process.exit(failures ? 1 : 0);
