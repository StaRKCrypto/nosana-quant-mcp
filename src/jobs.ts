/**
 * Nosana GPU job-definition builder + validator.
 *
 * Schema reference (verified 2026-12-27):
 *  - https://learn.nosana.com/deployments/jobs/job-definition/intro.html
 *  - https://learn.nosana.com/inference/examples/multi_job.html
 *  - https://api.nosana.com/api/openapi.json (DeploymentManagerJobDefinition / ClientManagerJobDefinition)
 *  - Official templates served by https://api.nosana.com/templates/<id> (Ollama 0.35.1, vLLM v0.32.0)
 * Validation uses the official `validateJobDefinition` from @nosana/kit (Nosana's own schema).
 */
import { validateJobDefinition } from "@nosana/kit";
import { buildResearchPrompt, type ResearchKind } from "./market.js";

export type Engine = "python" | "ollama" | "vllm";

export interface BuildJobOptions {
  engine: Engine;
  research: ResearchKind;
  coins?: string[];
  limit?: number;
  query?: string;
  /** Model name. Ollama tag (e.g. qwen3.5:9b) or HF repo for vLLM. */
  model?: string;
  /** Minimum GPU VRAM in MB advertised to the scheduler. */
  vramMb?: number;
  /** Keep the inference server alive (service mode) instead of a one-shot batch analysis. */
  serve?: boolean;
}

export const DEFAULTS = {
  ollamaImage: "docker.io/ollama/ollama:0.35.1",
  vllmImage: "docker.io/vllm/vllm-openai:v0.32.0",
  pythonImage: "docker.io/library/python:3.12-slim",
  ollamaModel: "qwen3.5:9b",
  vllmModel: "Qwen/Qwen3-8B",
};

/**
 * Stdlib-only Python research runner executed INSIDE the Nosana GPU node.
 * It pulls live data itself at run time, builds the grounded prompt, calls the
 * local OpenAI-compatible / Ollama endpoint when an LLM engine is present, and
 * prints a JSON report to stdout (captured in the Nosana job logs / results).
 */
export const RUNNER_PY = String.raw`
import json, os, sys, time, urllib.request, datetime

KIND = os.environ.get("RESEARCH_KIND", "market_overview")
COINS = [c.strip().upper() for c in os.environ.get("COINS", "BTC,ETH,SOL").split(",") if c.strip()]
LIMIT = int(os.environ.get("LIMIT", "15"))
QUERY = os.environ.get("QUERY", "").lower()
ENGINE = os.environ.get("ENGINE", "none")
MODEL = os.environ.get("MODEL", "")
LLM_BASE = os.environ.get("LLM_BASE", "")
FALLBACK = os.environ.get("PROMPT_FALLBACK_B64", "")

def http(url, body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"content-type": "application/json", "user-agent": "nosana-quant-mcp"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())

def f(v):
    try:
        return None if v in (None, "") else float(v)
    except Exception:
        return None

def hl_perps(coins=None, limit=20):
    meta, ctxs = http("https://api.hyperliquid.xyz/info", {"type": "metaAndAssetCtxs"})
    rows = []
    for u, c in zip(meta["universe"], ctxs):
        if u.get("isDelisted"):
            continue
        mark, prev, oi, fr = f(c.get("markPx")), f(c.get("prevDayPx")), f(c.get("openInterest")), f(c.get("funding"))
        rows.append({
            "coin": u["name"], "markPx": mark,
            "change24hPct": (mark - prev) / prev * 100 if mark is not None and prev else None,
            "fundingHourly": fr, "fundingAprPct": fr * 24 * 365 * 100 if fr is not None else None,
            "openInterestUsd": oi * mark if oi is not None and mark is not None else None,
            "dayNotionalVolumeUsd": f(c.get("dayNtlVlm")),
        })
    if coins:
        rows = [r for r in rows if r["coin"].upper() in coins]
    else:
        rows.sort(key=lambda r: r["dayNotionalVolumeUsd"] or 0, reverse=True)
    return rows[:limit]

def arr(v):
    if isinstance(v, list):
        return v
    try:
        return json.loads(v) if v else []
    except Exception:
        return []

def polymarket(limit=15, query=""):
    n = 100 if query else limit
    ms = http("https://gamma-api.polymarket.com/markets?limit=%d&active=true&closed=false&order=volume24hr&ascending=false" % n)
    rows = [{
        "question": m.get("question"), "slug": m.get("slug"),
        "outcomes": arr(m.get("outcomes")), "outcomePrices": [f(p) for p in arr(m.get("outcomePrices"))],
        "bestBid": f(m.get("bestBid")), "bestAsk": f(m.get("bestAsk")),
        "oneDayPriceChange": f(m.get("oneDayPriceChange")),
        "volume24hrUsd": f(m.get("volume24hr")), "liquidityUsd": f(m.get("liquidity")), "endDate": m.get("endDate"),
    } for m in ms]
    if query:
        rows = [r for r in rows if query in (r["question"] or "").lower()]
    return rows[:limit]

def cross(coin):
    out = {}
    try:
        out["binance"] = http("https://fapi.binance.com/fapi/v1/premiumIndex?symbol=%sUSDT" % coin)
    except Exception as e:
        out["binance"] = {"error": str(e)}
    try:
        out["bybit"] = http("https://api.bybit.com/v5/market/tickers?category=linear&symbol=%sUSDT" % coin)["result"]["list"][0]
    except Exception as e:
        out["bybit"] = {"error": str(e)}
    try:
        out["okx"] = http("https://www.okx.com/api/v5/public/funding-rate?instId=%s-USDT-SWAP" % coin)["data"][0]
    except Exception as e:
        out["okx"] = {"error": str(e)}
    return out

def gather():
    if KIND == "funding_regime":
        return {"hyperliquid": hl_perps(COINS, len(COINS)), "crossVenue": {c: cross(c) for c in COINS}}, \
            "Classify the perpetual funding regime for each coin (crowded long / neutral / crowded short), compare funding across venues, flag divergences and open-interest concentration, and list concrete risks. Cite the exact numbers you use."
    if KIND == "polymarket_brief":
        return {"polymarket": polymarket(LIMIT, QUERY)}, \
            "Write a prediction-market brief: implied probabilities, 24h repricing, liquidity/spread quality, and which markets look most information-rich. Cite the exact numbers you use."
    return {"hyperliquidTopPerps": hl_perps(None, LIMIT), "polymarketTopMarkets": polymarket(10)}, \
        "Summarise the current crypto derivatives and prediction-market landscape: leaders by volume and open interest, notable 24h moves, funding extremes, and the most active Polymarket questions. Cite the exact numbers you use."

SYSTEM = "You are a quantitative crypto research analyst. Use ONLY the JSON data provided. Never invent prices, funding rates or probabilities. If a field is null, say it is unavailable. This is research, not financial advice."

def wait_llm(base, path, tries=240):
    for _ in range(tries):
        try:
            urllib.request.urlopen(base + path, timeout=5)
            return True
        except Exception:
            time.sleep(5)
    return False

def ask(prompt):
    if ENGINE == "ollama":
        if not wait_llm(LLM_BASE, "/api/tags"):
            return {"error": "ollama endpoint never became healthy"}
        r = http(LLM_BASE + "/api/chat", {"model": MODEL, "stream": False, "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": prompt}]}, timeout=900)
        return {"model": MODEL, "text": r.get("message", {}).get("content"), "eval_count": r.get("eval_count")}
    if ENGINE == "vllm":
        if not wait_llm(LLM_BASE, "/health"):
            return {"error": "vllm endpoint never became healthy"}
        r = http(LLM_BASE + "/v1/chat/completions", {"model": MODEL, "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": prompt}], "max_tokens": 1500, "temperature": 0.2}, timeout=900)
        return {"model": MODEL, "text": r["choices"][0]["message"]["content"], "usage": r.get("usage")}
    return None

def main():
    started = datetime.datetime.now(datetime.timezone.utc).isoformat()
    live_error = None
    try:
        data, task = gather()
        fetched_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
    except Exception as e:
        live_error = str(e)
        data, task, fetched_at = None, None, None
    if data is not None:
        prompt = task + "\n\nDATA (fetched live at %s):\n%s" % (fetched_at, json.dumps(data, indent=1))
    elif FALLBACK:
        import base64
        prompt = base64.b64decode(FALLBACK).decode()
    else:
        prompt = None
    report = {
        "runner": "nosana-quant-mcp research runner",
        "research": KIND, "engine": ENGINE, "startedAt": started,
        "dataFetchedAt": fetched_at, "liveFetchError": live_error,
        "data": data, "prompt": prompt,
    }
    if ENGINE in ("ollama", "vllm") and prompt:
        try:
            report["analysis"] = ask(prompt)
        except Exception as e:
            report["analysis"] = {"error": str(e)}
    report["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    print("===NOSANA_QUANT_REPORT_BEGIN===")
    print(json.dumps(report, indent=1))
    print("===NOSANA_QUANT_REPORT_END===")

main()
`.trim();

function runnerCmd(): string {
  const b64 = Buffer.from(RUNNER_PY, "utf8").toString("base64");
  return `python -c "import base64;exec(base64.b64decode('${b64}').decode())"`;
}

export async function buildJob(o: BuildJobOptions) {
  const engine = o.engine;
  const serve = !!o.serve && engine !== "python";
  // Snapshot prompt embedded as a fallback if the node cannot reach the public APIs at run time.
  const snap = await buildResearchPrompt(o.research, { coins: o.coins, limit: o.limit, query: o.query });
  const fallback = Buffer.from(`${snap.user}`, "utf8").toString("base64");
  const env: Record<string, string> = {
    RESEARCH_KIND: o.research,
    COINS: (o.coins?.length ? o.coins : ["BTC", "ETH", "SOL"]).join(","),
    LIMIT: String(o.limit ?? 15),
    QUERY: o.query ?? "",
    ENGINE: engine === "python" ? "none" : engine,
    PROMPT_FALLBACK_B64: fallback,
  };

  const ops: any[] = [];
  let model = o.model;
  let vram = o.vramMb;

  if (engine === "ollama") {
    model ??= DEFAULTS.ollamaModel;
    vram ??= 9216;
    env.MODEL = model;
    env.LLM_BASE = "http://llm:11434";
    ops.push({
      id: "llm",
      type: "container/run",
      args: {
        image: DEFAULTS.ollamaImage,
        gpu: true,
        ...(serve ? { expose: [{ port: 11434, health_checks: [{ path: "/api/tags", type: "http", method: "GET", continuous: false, expected_status: 200 }] }] } : {}),
        resources: [{ type: "Ollama", model }],
      },
      ...(serve ? {} : { execution: { group: "research", stop_if_dependent_stops: true } }),
    });
  } else if (engine === "vllm") {
    model ??= DEFAULTS.vllmModel;
    vram ??= 24576;
    env.MODEL = model;
    env.LLM_BASE = "http://llm:8000";
    ops.push({
      id: "llm",
      type: "container/run",
      args: {
        image: DEFAULTS.vllmImage,
        gpu: true,
        entrypoint: ["vllm", "serve"],
        cmd: [model, "--served-model-name", model, "--host", "0.0.0.0", "--port", "8000", "--gpu-memory-utilization", "0.90"],
        ...(serve ? { expose: [{ port: 8000, health_checks: [{ path: "/health", type: "http", method: "GET", continuous: true, expected_status: 200 }] }] } : {}),
      },
      ...(serve ? {} : { execution: { group: "research", stop_if_dependent_stops: true } }),
    });
  } else {
    vram ??= 4096;
  }

  if (!serve) {
    ops.push({
      id: "research",
      type: "container/run",
      args: {
        image: DEFAULTS.pythonImage,
        gpu: engine === "python",
        cmd: runnerCmd(),
        env,
      },
      ...(engine !== "python" ? { execution: { group: "research", depends_on: ["llm"] } } : {}),
    });
  }

  const job: any = {
    version: "0.1",
    type: "container",
    meta: {
      trigger: "nosana-quant-mcp",
      system_requirements: { vram_total_mb: vram },
    },
    ops,
  };
  if (serve) job.stay_alive = true;

  const validation = validateJob(job);
  return {
    job,
    validation,
    engine,
    model: model ?? null,
    mode: serve ? "service" : "batch",
    research: o.research,
    snapshotFetchedAt: snap.fetchedAt,
    notes: [
      "Batch LLM jobs put the 'llm' server and the 'research' op in the same execution group so they run in parallel; ops reach each other by op id as hostname (research -> http://llm:11434 / http://llm:8000).",
      "The research op fetches live Hyperliquid / Polymarket / Binance / Bybit / OKX data at run time; PROMPT_FALLBACK_B64 holds a snapshot taken when this spec was generated.",
      "Credit-paid jobs must set timeout >= 3600 seconds when posted via POST /jobs/list.",
    ],
  };
}

export function validateJob(job: unknown) {
  const r: any = validateJobDefinition(job as any);
  const errors = (r.errors ?? []).map((e: any) => ({
    path: e.path,
    expected: e.expected,
    message: typeof e.description === "string" ? e.description.trim() : undefined,
    value: e.value,
  }));
  const warnings: string[] = [];
  const j: any = job;
  if (j && typeof j === "object") {
    if (j.version && j.version !== "0.1") warnings.push(`version "${j.version}" is unusual; official templates use "0.1".`);
    const ops: any[] = Array.isArray(j.ops) ? j.ops : [];
    if (ops.length && !ops.some((op) => op?.args?.gpu === true)) warnings.push("No op sets args.gpu=true; the job will not request a GPU.");
    if (!j.meta?.system_requirements?.vram_total_mb) warnings.push("meta.system_requirements.vram_total_mb is not set; the scheduler may place the job on a GPU with too little VRAM.");
    const text = JSON.stringify(j);
    if (/(PRIVATE KEY|nos_[A-Za-z0-9]{20,}|SECRET_ACCESS_KEY)/.test(text)) warnings.push("Job definition appears to contain a secret. Never pin secrets to public IPFS.");
  }
  return { valid: !!r.success, errors, warnings, validator: "@nosana/kit validateJobDefinition (official Nosana schema)" };
}
