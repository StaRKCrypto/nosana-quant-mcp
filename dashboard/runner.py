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