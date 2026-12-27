// Nosana Quant MCP dashboard. All market figures are fetched live from public APIs.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const fmtPx = (v) => v === null ? "—" : v >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 1 }) : v >= 1 ? v.toLocaleString("en-US", { maximumFractionDigits: 3 }) : v.toPrecision(4);
const fmtUsd = (v) => v === null ? "—" : v >= 1e9 ? "$" + (v / 1e9).toFixed(2) + "B" : v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + v.toFixed(0);
const fmtPct = (v, d = 2) => v === null ? "—" : (v > 0 ? "+" : "") + v.toFixed(d) + "%";
const cls = (v) => v === null ? "" : v >= 0 ? "up" : "down";
const timeIST = (d = new Date()) => d.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }) + " IST";

async function getJson(url, init) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(url + " → HTTP " + r.status);
  return r.json();
}
const hlInfo = (body) => getJson("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// ---------- data layer (mirrors src/market.ts) ----------
async function hyperliquidPerps({ coins, limit = 20, sortBy = "volume" } = {}) {
  const [meta, ctxs] = await hlInfo({ type: "metaAndAssetCtxs" });
  let rows = meta.universe.map((u, i) => {
    const c = ctxs[i] || {};
    const mark = num(c.markPx), prev = num(c.prevDayPx), oi = num(c.openInterest), f = num(c.funding);
    return { coin: u.name, delisted: !!u.isDelisted, markPx: mark, oraclePx: num(c.oraclePx), prevDayPx: prev,
      change24hPct: mark !== null && prev ? ((mark - prev) / prev) * 100 : null,
      fundingHourly: f, fundingAprPct: f !== null ? f * 24 * 365 * 100 : null,
      openInterestCoins: oi, openInterestUsd: oi !== null && mark !== null ? oi * mark : null,
      dayNotionalVolumeUsd: num(c.dayNtlVlm), premium: num(c.premium), maxLeverage: num(u.maxLeverage) };
  }).filter((r) => !r.delisted).map(({ delisted, ...r }) => r);
  const want = coins?.map((c) => c.toUpperCase());
  if (want?.length) rows = rows.filter((r) => want.includes(r.coin.toUpperCase()));
  rows.sort((a, b) => sortBy === "openInterest" ? (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0) : sortBy === "fundingAbs" ? Math.abs(b.fundingHourly ?? 0) - Math.abs(a.fundingHourly ?? 0) : (b.dayNotionalVolumeUsd ?? 0) - (a.dayNotionalVolumeUsd ?? 0));
  return { source: "Hyperliquid info API (POST /info, type=metaAndAssetCtxs)", fetchedAt: new Date().toISOString(), universeSize: meta.universe.length, rows: rows.slice(0, want?.length ? want.length : limit) };
}
const parseArr = (v) => { if (Array.isArray(v)) return v; try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } };
async function polymarketMarkets({ limit = 15, query, order = "volume24hr" } = {}) {
  const p = new URLSearchParams({ limit: String(query ? 100 : limit), active: "true", closed: "false", order, ascending: "false" });
  const data = await getJson("https://gamma-api.polymarket.com/markets?" + p);
  let rows = data.map((m) => { const bid = num(m.bestBid), ask = num(m.bestAsk); return {
    id: String(m.id), question: m.question, slug: m.slug, url: "https://polymarket.com/market/" + m.slug,
    outcomes: parseArr(m.outcomes).map(String), outcomePrices: parseArr(m.outcomePrices).map(Number),
    bestBid: bid, bestAsk: ask, spread: bid !== null && ask !== null ? ask - bid : num(m.spread),
    lastTradePrice: num(m.lastTradePrice), oneDayPriceChange: num(m.oneDayPriceChange),
    volume24hrUsd: num(m.volume24hr), volumeUsd: num(m.volumeNum ?? m.volume), liquidityUsd: num(m.liquidityNum ?? m.liquidity), endDate: m.endDate ?? null }; });
  if (query) { const q = query.toLowerCase(); rows = rows.filter((r) => r.question?.toLowerCase().includes(q) || r.slug?.toLowerCase().includes(q)); }
  return { source: "Polymarket Gamma API (GET /markets, active & open, sorted by " + order + ")", fetchedAt: new Date().toISOString(), rows: rows.slice(0, limit) };
}
async function predicted(coins) {
  const data = await hlInfo({ type: "predictedFundings" });
  const want = coins.map((c) => c.toUpperCase());
  return data.filter(([c]) => want.includes(String(c).toUpperCase())).map(([coin, venues]) => ({ coin, venues: venues.map(([venue, v]) => ({ venue, fundingRate: num(v?.fundingRate), intervalHours: num(v?.fundingIntervalHours),
    fundingAprPct: num(v?.fundingRate) !== null && num(v?.fundingIntervalHours) ? num(v.fundingRate) * (24 / num(v.fundingIntervalHours)) * 365 * 100 : null,
    nextFundingTime: v?.nextFundingTime ? new Date(v.nextFundingTime).toISOString() : null })) }));
}
const safe = async (p) => { try { return await p; } catch (e) { return { error: String(e.message || e) }; } };
async function crossVenuePerp(coin = "BTC") {
  const c = coin.toUpperCase();
  const [hl, bn, by, ok, okOi, pred] = await Promise.all([
    safe(hyperliquidPerps({ coins: [c] })),
    safe(getJson("https://fapi.binance.com/fapi/v1/premiumIndex?symbol=" + c + "USDT")),
    safe(getJson("https://api.bybit.com/v5/market/tickers?category=linear&symbol=" + c + "USDT")),
    safe(getJson("https://www.okx.com/api/v5/public/funding-rate?instId=" + c + "-USDT-SWAP")),
    safe(getJson("https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=" + c + "-USDT-SWAP")),
    safe(predicted([c])),
  ]);
  const h = hl?.rows?.[0], b = by?.result?.list?.[0], o = ok?.data?.[0];
  const venues = [
    { venue: "Hyperliquid", markPx: h?.markPx ?? null, fundingRate: h?.fundingHourly ?? null, fundingIntervalHours: 1, openInterestUsd: h?.openInterestUsd ?? null, error: hl?.error },
    { venue: "Binance USD-M", markPx: num(bn?.markPrice), fundingRate: num(bn?.lastFundingRate), fundingIntervalHours: 8, openInterestUsd: null, error: bn?.error },
    { venue: "Bybit Linear", markPx: num(b?.markPrice), fundingRate: num(b?.fundingRate), fundingIntervalHours: 8, openInterestUsd: num(b?.openInterestValue), error: by?.error },
    { venue: "OKX Swap", markPx: null, fundingRate: num(o?.fundingRate), fundingIntervalHours: 8, openInterestUsd: num(okOi?.data?.[0]?.oiUsd), error: ok?.error },
  ].map((v) => ({ ...v, fundingAprPct: v.fundingRate !== null ? v.fundingRate * (24 / v.fundingIntervalHours) * 365 * 100 : null }));
  return { coin: c, fetchedAt: new Date().toISOString(), venues, hyperliquidPredictedFundings: pred };
}
async function buildResearchPrompt(kind, { coins, limit, query } = {}) {
  const fetchedAt = new Date().toISOString();
  let context, task;
  if (kind === "funding_regime") {
    const cs = coins?.length ? coins : ["BTC", "ETH", "SOL"];
    const [perps, cross] = await Promise.all([hyperliquidPerps({ coins: cs }), Promise.all(cs.map(crossVenuePerp))]);
    context = { hyperliquid: perps, crossVenue: cross };
    task = "Classify the perpetual funding regime for each coin (crowded long / neutral / crowded short), compare funding across Hyperliquid, Binance, Bybit and OKX after normalising to APR, flag divergences and open-interest concentration, and list concrete risks. Cite the exact numbers you use.";
  } else if (kind === "polymarket_brief") {
    context = await polymarketMarkets({ limit: limit ?? 12, query });
    task = "Write a prediction-market brief of the listed Polymarket markets: implied probabilities, 24h repricing (oneDayPriceChange), liquidity/spread quality, and which markets look most information-rich. Cite the exact numbers you use.";
  } else {
    const [perps, pm] = await Promise.all([hyperliquidPerps({ limit: limit ?? 15 }), polymarketMarkets({ limit: 10 })]);
    context = { hyperliquidTopPerps: perps, polymarketTopMarkets: pm };
    task = "Summarise the current crypto derivatives and prediction-market landscape from the data: leaders by volume and open interest, notable 24h moves, funding extremes, and the most active Polymarket questions. Cite the exact numbers you use.";
  }
  const system = "You are a quantitative crypto research analyst. Use ONLY the JSON data provided. Never invent prices, funding rates or probabilities. If a field is null, say it is unavailable. This is research, not financial advice.";
  return { kind, fetchedAt, system, user: task + "\n\nDATA (fetched live at " + fetchedAt + "):\n" + JSON.stringify(context, null, 1), context };
}

// ---------- Nosana job builder (mirrors src/jobs.ts) ----------
const DEFAULTS = { ollamaImage: "docker.io/ollama/ollama:0.35.1", vllmImage: "docker.io/vllm/vllm-openai:v0.32.0", pythonImage: "docker.io/library/python:3.12-slim", ollamaModel: "qwen3.5:9b", vllmModel: "Qwen/Qwen3-8B" };
let runnerPromise;
const runnerB64 = () => (runnerPromise ??= fetch("runner.py").then((r) => r.text()).then((t) => b64(t.trim())));
function b64(str) { const bytes = new TextEncoder().encode(str); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }

async function buildJob(o) {
  const engine = o.engine, serve = !!o.serve && engine !== "python";
  const snap = await buildResearchPrompt(o.research, { coins: o.coins, limit: o.limit, query: o.query });
  const env = { RESEARCH_KIND: o.research, COINS: (o.coins?.length ? o.coins : ["BTC", "ETH", "SOL"]).join(","), LIMIT: String(o.limit ?? 15), QUERY: o.query ?? "", ENGINE: engine === "python" ? "none" : engine, PROMPT_FALLBACK_B64: b64(snap.user) };
  const ops = [];
  let model = o.model || undefined, vram = o.vramMb || undefined;
  if (engine === "ollama") {
    model ??= DEFAULTS.ollamaModel; vram ??= 9216; env.MODEL = model; env.LLM_BASE = "http://llm:11434";
    ops.push({ id: "llm", type: "container/run", args: { image: DEFAULTS.ollamaImage, gpu: true, resources: [{ type: "Ollama", model }] }, ...(serve ? {} : { execution: { group: "research", stop_if_dependent_stops: true } }) });
  } else if (engine === "vllm") {
    model ??= DEFAULTS.vllmModel; vram ??= 24576; env.MODEL = model; env.LLM_BASE = "http://llm:8000";
    ops.push({ id: "llm", type: "container/run", args: { image: DEFAULTS.vllmImage, gpu: true, entrypoint: ["vllm", "serve"], cmd: [model, "--served-model-name", model, "--host", "0.0.0.0", "--port", "8000", "--gpu-memory-utilization", "0.90"], ...(serve ? { expose: [{ port: 8000, health_checks: [{ path: "/health", type: "http", method: "GET", continuous: true, expected_status: 200 }] }] } : {}) }, ...(serve ? {} : { execution: { group: "research", stop_if_dependent_stops: true } }) });
  } else vram ??= 4096;
  if (engine === "ollama" && serve) ops[0].args.expose = [{ port: 11434, health_checks: [{ path: "/api/tags", type: "http", method: "GET", continuous: false, expected_status: 200 }] }];
  if (!serve) {
    const rb = await runnerB64();
    ops.push({ id: "research", type: "container/run", args: { image: DEFAULTS.pythonImage, gpu: engine === "python", cmd: `python -c "import base64;exec(base64.b64decode('${rb}').decode())"`, env }, ...(engine !== "python" ? { execution: { group: "research", depends_on: ["llm"] } } : {}) });
  }
  const job = { version: "0.1", type: "container", meta: { trigger: "nosana-quant-mcp", system_requirements: { vram_total_mb: vram } }, ops };
  if (serve) job.stay_alive = true;
  return { job, engine, model: model ?? null, mode: serve ? "service" : "batch", research: o.research, snapshotFetchedAt: snap.fetchedAt };
}
async function validateRemote(job) {
  const r = await fetch("/api/validate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ job }) });
  return r.json();
}
function renderValidation(el, v) {
  if (!v) { el.innerHTML = ""; return; }
  const lines = [];
  lines.push(v.valid ? '<div class="ok">✓ valid — ' + esc(v.validator) + "</div>" : '<div class="e">✗ invalid — ' + esc(v.validator || "") + "</div>");
  for (const e of v.errors || []) lines.push('<div class="e">• ' + esc(e.path || "") + " " + esc(e.message || e.expected || "") + "</div>");
  for (const w of v.warnings || []) lines.push('<div class="w">⚠ ' + esc(w) + "</div>");
  el.innerHTML = lines.join("");
}

// ---------- markets rendering ----------
let hlCache = null;
async function loadMarkets() {
  const pill = $("#livePill");
  try {
    const [hl, pm] = await Promise.all([hyperliquidPerps({ limit: 18 }), polymarketMarkets({ limit: 10 })]);
    hlCache = hl;
    $("#hlTable tbody").innerHTML = hl.rows.map((r) => `<tr><td>${esc(r.coin)}</td><td>${fmtPx(r.markPx)}</td><td class="${cls(r.change24hPct)}">${fmtPct(r.change24hPct)}</td><td>${r.fundingHourly === null ? "—" : (r.fundingHourly * 100).toFixed(4) + "%"}</td><td class="${cls(r.fundingAprPct)}">${fmtPct(r.fundingAprPct, 1)}</td><td>${fmtUsd(r.openInterestUsd)}</td><td>${fmtUsd(r.dayNotionalVolumeUsd)}</td></tr>`).join("");
    $("#pmList").innerHTML = pm.rows.map((m) => { const p = m.outcomePrices[0] ?? null; return `<a class="pm" href="${esc(m.url)}" target="_blank" rel="noopener"><div class="q">${esc(m.question)}</div><div class="prob">${p === null ? "—" : (p * 100).toFixed(1) + "%"}</div><div class="bar"><i style="width:${p === null ? 0 : Math.max(1, p * 100)}%"></i></div><div class="meta"><span>${esc(m.outcomes[0] || "Yes")}</span><span>24h vol ${fmtUsd(m.volume24hrUsd)}</span><span>liq ${fmtUsd(m.liquidityUsd)}</span><span class="${cls(m.oneDayPriceChange)}">1d Δ ${m.oneDayPriceChange === null ? "—" : (m.oneDayPriceChange * 100).toFixed(1) + " pts"}</span><span>bid/ask ${m.bestBid ?? "—"} / ${m.bestAsk ?? "—"}</span></div></a>`; }).join("");
    $("#ticker").innerHTML = hl.rows.slice(0, 8).map((r) => `<span><b>${esc(r.coin)}</b> ${fmtPx(r.markPx)} <i class="${cls(r.change24hPct)}" style="font-style:normal">${fmtPct(r.change24hPct)}</i></span>`).join("");
    $('[data-k="hl"]').textContent = hl.universeSize;
    $('[data-k="pm"]').textContent = pm.rows.length + " loaded";
    $("#marketsUpdated").textContent = "updated " + timeIST();
    pill.className = "live-pill ok"; pill.querySelector("span").textContent = "live · " + timeIST();
  } catch (e) {
    pill.className = "live-pill err"; pill.querySelector("span").textContent = "feed error";
    console.error(e);
  }
}
async function loadVenues(coin) {
  $("#venues").innerHTML = '<div class="muted">Loading live data…</div>';
  const d = await crossVenuePerp(coin);
  $("#venues").innerHTML = d.venues.map((v) => `<div class="venue"><small>${esc(v.venue)}</small><div class="apr ${cls(v.fundingAprPct)}">${v.fundingAprPct === null ? "—" : fmtPct(v.fundingAprPct, 2)}</div><div class="kv"><span>funding / ${v.fundingIntervalHours}h</span><span>${v.fundingRate === null ? "—" : (v.fundingRate * 100).toFixed(4) + "%"}</span></div><div class="kv"><span>mark</span><span>${fmtPx(v.markPx)}</span></div><div class="kv"><span>open interest</span><span>${fmtUsd(v.openInterestUsd)}</span></div>${v.error ? '<div class="kv down">' + esc(v.error) + "</div>" : ""}</div>`).join("");
}
async function loadGpus() {
  try {
    const [mk, stats] = await Promise.all([getJson("/api/nosana/markets/"), getJson("/api/nosana/jobs/stats").catch(() => null)]);
    const nos = await getJson("/api/nosana/markets/price").catch(() => null);
    const rows = mk.map((m) => ({ ...m })).sort((a, b) => (a.usd_reward_per_hour ?? 1e9) - (b.usd_reward_per_hour ?? 1e9));
    $("#gpuTable tbody").innerHTML = rows.map((m) => `<tr><td>${esc(m.name)}</td><td>${esc(m.type)}</td><td>${m.usd_reward_per_hour == null ? "—" : "$" + Number(m.usd_reward_per_hour).toFixed(3)}</td><td><a class="link" target="_blank" rel="noopener" href="https://explore.nosana.com/markets/${esc(m.address)}">${esc(m.address.slice(0, 6))}…${esc(m.address.slice(-4))}</a></td></tr>`).join("");
    $('[data-k="nm"]').textContent = mk.length;
    $('[data-k="nos"]').textContent = nos?.price ? "$" + Number(nos.price).toFixed(4) : "—";
    $('[data-k="jc"]').textContent = stats?.completed ? Number(stats.completed).toLocaleString("en-US") : "—";
    $("#gpuUpdated").textContent = "updated " + timeIST();
  } catch (e) { $("#gpuTable tbody").innerHTML = '<tr><td colspan="4" class="down">' + esc(e.message) + "</td></tr>"; }
}

// ---------- builder UI ----------
let engine = "ollama", lastSpec = null;
$("#engineSeg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; engine = b.dataset.engine; $$("#engineSeg button").forEach((x) => x.classList.toggle("on", x === b)); });
function builderOpts() {
  return { engine, research: $("#researchSel").value, coins: $("#coinsIn").value.split(",").map((s) => s.trim()).filter(Boolean), model: $("#modelIn").value.trim() || undefined,
    limit: Number($("#limitIn").value) || 15, vramMb: Number($("#vramIn").value) || undefined, query: $("#queryIn").value.trim() || undefined, serve: $("#serveIn").checked };
}
$("#builderForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#buildBtn"); btn.disabled = true; btn.textContent = "Fetching live data…";
  try {
    const r = await buildJob(builderOpts());
    lastSpec = r.job;
    $("#specOut").textContent = JSON.stringify(r.job, null, 2);
    const v = await validateRemote(r.job);
    const badge = $("#validBadge"); badge.textContent = v.valid ? "valid · official schema" : "invalid"; badge.className = "badge " + (v.valid ? "ok" : "bad");
    renderValidation($("#validationOut"), v);
    $("#validationOut").insertAdjacentHTML("beforeend", '<div class="muted">snapshot embedded at ' + esc(r.snapshotFetchedAt) + " · mode " + esc(r.mode) + (r.model ? " · model " + esc(r.model) : "") + "</div>");
  } catch (err) { $("#specOut").textContent = "Error: " + err.message; }
  btn.disabled = false; btn.textContent = "Build from live data";
});
$("#copySpec").addEventListener("click", () => lastSpec && navigator.clipboard.writeText(JSON.stringify(lastSpec, null, 2)));
$("#downloadSpec").addEventListener("click", () => { if (!lastSpec) return; const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([JSON.stringify(lastSpec, null, 2)], { type: "application/json" })); a.download = "nosana-" + engine + "-research.job.json"; a.click(); });
$("#validateBtn").addEventListener("click", async () => { const v = await validateRemote($("#validateIn").value); renderValidation($("#validateOut"), v); });
$("#loadBroken").addEventListener("click", () => { $("#validateIn").value = JSON.stringify({ version: "0.1", ops: [{ type: "container/run", id: "broken", args: { gpu: true } }] }, null, 2); });

// ---------- MCP explorer ----------
const TOOLS = [
  { name: "hyperliquid_perp_snapshot", kind: "live data", desc: "Live Hyperliquid perpetual markets: mark/oracle price, 24h change, hourly funding (+APR), open interest and 24h volume.", args: { coins: "BTC,ETH,SOL", limit: 10, sort_by: "volume" }, run: (a) => hyperliquidPerps({ coins: splitCoins(a.coins), limit: Number(a.limit) || 10, sortBy: a.sort_by || "volume" }) },
  { name: "polymarket_snapshot", kind: "live data", desc: "Live Polymarket markets sorted by 24h volume with implied prices, bid/ask, spread, 1-day change, volume and liquidity.", args: { limit: 8, query: "" }, run: (a) => polymarketMarkets({ limit: Number(a.limit) || 8, query: a.query || undefined }) },
  { name: "cross_venue_perp", kind: "live data", desc: "Mark price, funding normalised to APR and open interest for one coin across Hyperliquid, Binance, Bybit and OKX.", args: { coin: "BTC" }, run: (a) => crossVenuePerp(a.coin || "BTC") },
  { name: "build_research_prompt", kind: "live data", desc: "Fetches live data and returns a system + user prompt grounded only in that data, ready for GPU inference.", args: { kind: "funding_regime", coins: "BTC,ETH,SOL" }, run: (a) => buildResearchPrompt(a.kind || "market_overview", { coins: splitCoins(a.coins) }) },
  { name: "list_nosana_gpu_markets", kind: "Nosana", desc: "Live Nosana GPU markets with USD/hour pricing, via the dashboard's read-only proxy of api.nosana.com/markets.", args: {}, run: async () => { const m = await getJson("/api/nosana/markets/"); return { count: m.length, markets: m.map((x) => ({ address: x.address, slug: x.slug, name: x.name, type: x.type, usdPerHour: x.usd_reward_per_hour })) }; } },
  { name: "build_nosana_job", kind: "Nosana job", desc: "Generates a Nosana job definition for python / ollama / vllm research and validates it with the official schema.", args: { engine: "ollama", research: "market_overview", coins: "BTC,ETH,SOL" }, run: async (a) => { const r = await buildJob({ engine: a.engine || "ollama", research: a.research || "market_overview", coins: splitCoins(a.coins) }); return { ...r, validation: await validateRemote(r.job) }; } },
  { name: "validate_nosana_job", kind: "Nosana job", desc: "Validates a job definition with the official validateJobDefinition from @nosana/kit (runs server-side in a Pages Function).", args: { job: '{"version":"0.1","type":"container","ops":[{"type":"container/run","id":"hello","args":{"image":"ubuntu","cmd":"echo hi","gpu":true}}]}' }, run: (a) => validateRemote(a.job) },
  { name: "pin_nosana_job", kind: "MCP server only", desc: "Validates and pins a job definition to IPFS with Nosana's IPFS client. Runs in the MCP server; the dashboard does not pin.", args: {}, run: null },
  { name: "submit_nosana_job", kind: "MCP server only", desc: "Pins and posts a job to a Nosana GPU market using NOSANA_API_KEY (POST /jobs/list) or a Solana wallet. Requires confirm_spend=true. Runs only in the MCP server so credentials never reach the browser.", args: {}, run: null },
  { name: "get_nosana_job", kind: "Nosana", desc: "Reads a Nosana job by address: state, node, IPFS hashes, timestamps and result.", args: { address: "" }, run: async (a) => { if (!a.address) { const l = await recentJobs(); a.address = l[0]; } return getJson("/api/nosana/jobs/" + encodeURIComponent(a.address.trim())); } },
  { name: "stop_nosana_job", kind: "MCP server only", desc: "Stops a running credit-paid job via POST /jobs/{address}/stop. Requires NOSANA_API_KEY in the MCP server.", args: {}, run: null },
  { name: "nosana_status", kind: "MCP server only", desc: "Reports credential mode, Nosana API reachability and credit balance. Never returns secrets.", args: {}, run: async () => { const m = await getJson("/api/nosana/markets/"); return { apiBase: "https://api.nosana.com", marketsReachable: true, marketCount: m.length, note: "Credential mode is reported by the MCP server process (nosana_status)." }; } },
];
const splitCoins = (s) => (s || "").split(",").map((x) => x.trim()).filter(Boolean);
async function recentJobs() { const r = await fetch("/api/nosana/jobs/?limit=1").then((x) => x.json()).catch(() => null); return r?.jobs?.map((j) => j.address) ?? []; }
let currentTool = TOOLS[0];
function renderTools() {
  $("#toolList").innerHTML = TOOLS.map((t) => `<button class="tool ${t === currentTool ? "on" : ""}" data-tool="${t.name}"><b>${t.name}</b><small>${esc(t.kind)}</small></button>`).join("");
  $("#toolName").textContent = currentTool.name;
  $("#toolKind").textContent = currentTool.kind;
  $("#toolDesc").textContent = currentTool.desc;
  $("#toolArgs").innerHTML = Object.entries(currentTool.args).map(([k, v]) => `<label>${esc(k)}<input data-arg="${esc(k)}" value="${esc(v)}" spellcheck="false" /></label>`).join("");
  $("#runTool").disabled = !currentTool.run;
  $("#runTool").textContent = currentTool.run ? "Run live" : "Runs in MCP server";
  $("#toolOut").textContent = currentTool.run ? "Press Run live." : "This tool needs credentials or server-side IPFS access, so it is executed by the MCP server over stdio. See the config below.";
  $("#toolTiming").textContent = "";
}
$("#toolList").addEventListener("click", (e) => { const b = e.target.closest(".tool"); if (!b) return; currentTool = TOOLS.find((t) => t.name === b.dataset.tool); renderTools(); });
$("#runTool").addEventListener("click", async () => {
  if (!currentTool.run) return;
  const a = {}; $$("#toolArgs input").forEach((i) => (a[i.dataset.arg] = i.value));
  const t0 = performance.now();
  $("#toolOut").textContent = "Running…";
  try { const r = await currentTool.run(a); $("#toolOut").textContent = JSON.stringify(r, null, 2); }
  catch (e) { $("#toolOut").textContent = JSON.stringify({ error: e.message }, null, 2); }
  $("#toolTiming").textContent = Math.round(performance.now() - t0) + " ms · " + timeIST();
});

// ---------- job lookup ----------
async function lookup(addr) {
  $("#jobOut").textContent = "Loading…";
  try {
    const j = await getJson("/api/nosana/jobs/" + encodeURIComponent(addr.trim()));
    const states = { 0: "QUEUED", 1: "RUNNING", 2: "COMPLETED", 3: "STOPPED" };
    $("#jobOut").textContent = JSON.stringify({ address: j.address, state: states[j.state] ?? j.state, market: j.market, node: j.node, ipfsJob: j.ipfsJob, ipfsResult: j.ipfsResult, timeStart: j.timeStart ? new Date(j.timeStart * 1000).toISOString() : null, timeout: j.timeout, jobDefinition: j.jobDefinition, explorer: "https://explore.nosana.com/jobs/" + j.address }, null, 2);
  } catch (e) { $("#jobOut").textContent = "Error: " + e.message; }
}
$("#jobLookup").addEventListener("click", () => $("#jobAddr").value && lookup($("#jobAddr").value));
$("#recentJob").addEventListener("click", async () => { const [a] = await recentJobs(); if (a) { $("#jobAddr").value = a; lookup(a); } });

$("#coinSeg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; $$("#coinSeg button").forEach((x) => x.classList.toggle("on", x === b)); loadVenues(b.dataset.coin); });
$("#refreshMarkets").addEventListener("click", () => { loadMarkets(); });
setInterval(() => { $("#heroClock").textContent = timeIST(); }, 1000);

renderTools();
loadMarkets();
loadVenues("BTC");
loadGpus();
setInterval(loadMarkets, 60000);
