/**
 * Live market data fetchers. Every number returned here comes straight from a
 * public exchange / prediction-market API at request time. Nothing is cached
 * to disk and nothing is synthesised.
 */

export const SOURCES = {
  hyperliquid: "https://api.hyperliquid.xyz/info",
  polymarketGamma: "https://gamma-api.polymarket.com",
  binanceFutures: "https://fapi.binance.com",
  bybit: "https://api.bybit.com",
  okx: "https://www.okx.com",
} as const;

const UA = "nosana-quant-mcp/0.1 (+https://github.com/StaRKCrypto/nosana-quant-mcp)";

async function getJson<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "user-agent": UA, accept: "application/json", ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return (await res.json()) as T;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export interface PerpRow {
  coin: string;
  markPx: number | null;
  oraclePx: number | null;
  midPx: number | null;
  prevDayPx: number | null;
  change24hPct: number | null;
  /** Current hourly funding rate as a decimal (Hyperliquid funds every hour). */
  fundingHourly: number | null;
  fundingAprPct: number | null;
  openInterestCoins: number | null;
  openInterestUsd: number | null;
  dayNotionalVolumeUsd: number | null;
  premium: number | null;
  maxLeverage: number | null;
}

export async function hyperliquidPerps(opts: { coins?: string[]; limit?: number; sortBy?: "volume" | "openInterest" | "fundingAbs" } = {}) {
  const [meta, ctxs] = await getJson<[any, any[]]>(SOURCES.hyperliquid, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" }),
  });
  const want = opts.coins?.map((c) => c.toUpperCase());
  let rows: PerpRow[] = meta.universe.map((u: any, i: number) => {
    const c = ctxs[i] ?? {};
    const mark = num(c.markPx);
    const prev = num(c.prevDayPx);
    const oi = num(c.openInterest);
    const f = num(c.funding);
    return {
      coin: u.name,
      markPx: mark,
      oraclePx: num(c.oraclePx),
      midPx: num(c.midPx),
      prevDayPx: prev,
      change24hPct: mark !== null && prev ? ((mark - prev) / prev) * 100 : null,
      fundingHourly: f,
      fundingAprPct: f !== null ? f * 24 * 365 * 100 : null,
      openInterestCoins: oi,
      openInterestUsd: oi !== null && mark !== null ? oi * mark : null,
      dayNotionalVolumeUsd: num(c.dayNtlVlm),
      premium: num(c.premium),
      maxLeverage: num(u.maxLeverage),
      _delisted: !!u.isDelisted,
    } as PerpRow & { _delisted: boolean };
  }).filter((r: any) => !r._delisted)
    .map(({ _delisted, ...r }: any) => r);

  if (want?.length) rows = rows.filter((r) => want.includes(r.coin.toUpperCase()));
  const sortBy = opts.sortBy ?? "volume";
  rows.sort((a, b) => {
    if (sortBy === "openInterest") return (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0);
    if (sortBy === "fundingAbs") return Math.abs(b.fundingHourly ?? 0) - Math.abs(a.fundingHourly ?? 0);
    return (b.dayNotionalVolumeUsd ?? 0) - (a.dayNotionalVolumeUsd ?? 0);
  });
  const limit = opts.limit ?? (want?.length ? want.length : 20);
  return {
    source: "Hyperliquid info API (POST /info, type=metaAndAssetCtxs)",
    fetchedAt: new Date().toISOString(),
    universeSize: meta.universe.length,
    rows: rows.slice(0, limit),
  };
}

/** Hyperliquid predicted fundings across HlPerp / BinPerp / BybitPerp. */
export async function hyperliquidPredictedFundings(coins: string[]) {
  const data = await getJson<any[]>(SOURCES.hyperliquid, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "predictedFundings" }),
  });
  const want = coins.map((c) => c.toUpperCase());
  return data
    .filter(([coin]) => want.includes(String(coin).toUpperCase()))
    .map(([coin, venues]) => ({
      coin,
      venues: (venues as any[]).map(([venue, v]) => ({
        venue,
        fundingRate: num(v?.fundingRate),
        intervalHours: num(v?.fundingIntervalHours),
        fundingAprPct:
          num(v?.fundingRate) !== null && num(v?.fundingIntervalHours)
            ? (num(v?.fundingRate)! * (24 / num(v?.fundingIntervalHours)!) * 365 * 100)
            : null,
        nextFundingTime: v?.nextFundingTime ? new Date(v.nextFundingTime).toISOString() : null,
      })),
    }));
}

export interface PolymarketRow {
  id: string;
  question: string;
  slug: string;
  url: string;
  outcomes: string[];
  outcomePrices: number[];
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  lastTradePrice: number | null;
  oneDayPriceChange: number | null;
  volume24hrUsd: number | null;
  volumeUsd: number | null;
  liquidityUsd: number | null;
  endDate: string | null;
}

function parseArr(v: unknown): any[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
  }
  return [];
}

export async function polymarketMarkets(opts: { limit?: number; query?: string; order?: "volume24hr" | "liquidity" | "volume" } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 15, 1), 100);
  const order = opts.order ?? "volume24hr";
  const params = new URLSearchParams({
    limit: String(opts.query ? 100 : limit),
    active: "true",
    closed: "false",
    order,
    ascending: "false",
  });
  const data = await getJson<any[]>(`${SOURCES.polymarketGamma}/markets?${params}`);
  let rows: PolymarketRow[] = data.map((m) => {
    const bid = num(m.bestBid);
    const ask = num(m.bestAsk);
    return {
      id: String(m.id),
      question: m.question,
      slug: m.slug,
      url: `https://polymarket.com/market/${m.slug}`,
      outcomes: parseArr(m.outcomes).map(String),
      outcomePrices: parseArr(m.outcomePrices).map((p) => Number(p)),
      bestBid: bid,
      bestAsk: ask,
      spread: bid !== null && ask !== null ? ask - bid : num(m.spread),
      lastTradePrice: num(m.lastTradePrice),
      oneDayPriceChange: num(m.oneDayPriceChange),
      volume24hrUsd: num(m.volume24hr),
      volumeUsd: num(m.volumeNum ?? m.volume),
      liquidityUsd: num(m.liquidityNum ?? m.liquidity),
      endDate: m.endDate ?? null,
    };
  });
  if (opts.query) {
    const q = opts.query.toLowerCase();
    rows = rows.filter((r) => r.question?.toLowerCase().includes(q) || r.slug?.toLowerCase().includes(q));
  }
  return {
    source: "Polymarket Gamma API (GET /markets, active & open, sorted by " + order + ")",
    fetchedAt: new Date().toISOString(),
    rows: rows.slice(0, limit),
  };
}

/** Cross-venue perp comparison for one coin: Hyperliquid, Binance, Bybit, OKX. */
export async function crossVenuePerp(coin = "BTC") {
  const c = coin.toUpperCase();
  const safe = async <T>(p: Promise<T>) => { try { return await p; } catch (e) { return { error: String(e instanceof Error ? e.message : e) } as any; } };
  const [hl, bn, by, ok, okOi, pred] = await Promise.all([
    safe(hyperliquidPerps({ coins: [c] })),
    safe(getJson<any>(`${SOURCES.binanceFutures}/fapi/v1/premiumIndex?symbol=${c}USDT`)),
    safe(getJson<any>(`${SOURCES.bybit}/v5/market/tickers?category=linear&symbol=${c}USDT`)),
    safe(getJson<any>(`${SOURCES.okx}/api/v5/public/funding-rate?instId=${c}-USDT-SWAP`)),
    safe(getJson<any>(`${SOURCES.okx}/api/v5/public/open-interest?instType=SWAP&instId=${c}-USDT-SWAP`)),
    safe(hyperliquidPredictedFundings([c])),
  ]);
  const hlRow: PerpRow | undefined = hl?.rows?.[0];
  const byRow = by?.result?.list?.[0];
  const okRow = ok?.data?.[0];
  const venues = [
    {
      venue: "Hyperliquid",
      markPx: hlRow?.markPx ?? null,
      fundingRate: hlRow?.fundingHourly ?? null,
      fundingIntervalHours: 1,
      openInterestUsd: hlRow?.openInterestUsd ?? null,
      error: hl?.error,
    },
    {
      venue: "Binance USD-M",
      markPx: num(bn?.markPrice),
      fundingRate: num(bn?.lastFundingRate),
      fundingIntervalHours: 8,
      openInterestUsd: null,
      error: bn?.error,
    },
    {
      venue: "Bybit Linear",
      markPx: num(byRow?.markPrice),
      fundingRate: num(byRow?.fundingRate),
      fundingIntervalHours: 8,
      openInterestUsd: num(byRow?.openInterestValue),
      error: by?.error,
    },
    {
      venue: "OKX Swap",
      markPx: null,
      fundingRate: num(okRow?.fundingRate),
      fundingIntervalHours: 8,
      openInterestUsd: num(okOi?.data?.[0]?.oiUsd),
      error: ok?.error,
    },
  ].map((v) => ({
    ...v,
    fundingAprPct:
      v.fundingRate !== null ? v.fundingRate * (24 / v.fundingIntervalHours) * 365 * 100 : null,
  }));
  return {
    coin: c,
    fetchedAt: new Date().toISOString(),
    sources: [
      "Hyperliquid POST /info metaAndAssetCtxs + predictedFundings",
      "Binance GET /fapi/v1/premiumIndex",
      "Bybit GET /v5/market/tickers?category=linear",
      "OKX GET /api/v5/public/funding-rate + /public/open-interest",
    ],
    venues,
    hyperliquidPredictedFundings: Array.isArray(pred) ? pred : pred,
  };
}

export type ResearchKind = "funding_regime" | "polymarket_brief" | "market_overview";

/** Builds an LLM prompt grounded ONLY in freshly fetched live data. */
export async function buildResearchPrompt(kind: ResearchKind, opts: { coins?: string[]; limit?: number; query?: string } = {}) {
  const fetchedAt = new Date().toISOString();
  let context: unknown;
  let task: string;
  if (kind === "funding_regime") {
    const coins = opts.coins?.length ? opts.coins : ["BTC", "ETH", "SOL"];
    const [perps, cross] = await Promise.all([
      hyperliquidPerps({ coins }),
      Promise.all(coins.map((c) => crossVenuePerp(c))),
    ]);
    context = { hyperliquid: perps, crossVenue: cross };
    task = "Classify the perpetual funding regime for each coin (crowded long / neutral / crowded short), compare funding across Hyperliquid, Binance, Bybit and OKX after normalising to APR, flag divergences and open-interest concentration, and list concrete risks. Cite the exact numbers you use.";
  } else if (kind === "polymarket_brief") {
    context = await polymarketMarkets({ limit: opts.limit ?? 12, query: opts.query });
    task = "Write a prediction-market brief of the listed Polymarket markets: implied probabilities, 24h repricing (oneDayPriceChange), liquidity/spread quality, and which markets look most information-rich. Cite the exact numbers you use.";
  } else {
    const [perps, pm] = await Promise.all([
      hyperliquidPerps({ limit: opts.limit ?? 15 }),
      polymarketMarkets({ limit: 10 }),
    ]);
    context = { hyperliquidTopPerps: perps, polymarketTopMarkets: pm };
    task = "Summarise the current crypto derivatives and prediction-market landscape from the data: leaders by volume and open interest, notable 24h moves, funding extremes, and the most active Polymarket questions. Cite the exact numbers you use.";
  }
  const system = "You are a quantitative crypto research analyst. Use ONLY the JSON data provided. Never invent prices, funding rates or probabilities. If a field is null, say it is unavailable. This is research, not financial advice.";
  const user = `${task}\n\nDATA (fetched live at ${fetchedAt}):\n${JSON.stringify(context, null, 1)}`;
  return { kind, fetchedAt, system, user, context };
}
