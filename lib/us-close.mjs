const API = "https://api.nasdaq.com/api";
const HEADERS = {
  "accept-language": "en-US,en;q=0.9",
  origin: "https://www.nasdaq.com",
  referer: "https://www.nasdaq.com/market-activity/stocks/screener",
  "user-agent": "Mozilla/5.0",
};
const eastern = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const DAY = 86_400_000;
const sessionCaches = new WeakMap();

function isoDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value + "T") ? value : null;
}

function rawDay(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T00:00:00$/.test(value) ? isoDay(value.slice(0, 10)) : null;
}

function usSession(info, now) {
  const [today, clock] = eastern.format(now).split(" ");
  if (rawDay(info?.clndr_dt) !== today || typeof info?.isBusinessDay !== "boolean") return null;
  if (info.isBusinessDay) {
    const end = info.closeRaw;
    if (typeof end !== "string" || end.slice(0, 11) !== today + "T" || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(end.slice(11))) return null;
    if (clock >= end.slice(11)) return { day: today, usRegularCloseLocal: null };
  }
  const previous = [rawDay(info.prevTrdDTRaw), rawDay(info.trade_Date)]
    .filter((day) => day && day < today && ![0, 6].includes(new Date(day + "T00:00:00Z").getUTCDay()))
    .sort().at(-1);
  if (!previous || Date.parse(today) - Date.parse(previous) > 7 * DAY) return null;
  return { day: previous, usRegularCloseLocal: info.isBusinessDay ? info.closeRaw : null };
}

export function lastCompletedUsSession(info, now = Date.now()) {
  return usSession(info, now)?.day ?? null;
}

function price(value) {
  const amount = Number(String(value ?? "").replace(/^\$/, "").replaceAll(",", ""));
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function historicalClose(payload, day, symbol) {
  const [year, month, date] = day.split("-");
  if (payload?.data?.symbol !== symbol) return null;
  const rows = payload.data.tradesTable?.rows;
  const row = Array.isArray(rows) && rows.find((item) => item?.date === month + "/" + date + "/" + year);
  return price(row?.close);
}

export async function fetchUsCloses({ catalog, fetchJson, loadPublishedCloses, now = Date.now() }) {
  const result = { closes: new Map(), sources: new Map(), asOf: null, sessionDay: null, usRegularCloseLocal: null, errors: [] };
  async function request(path, label) {
    try {
      return await fetchJson(API + path, { headers: HEADERS });
    } catch (err) {
      result.errors.push(label + ": " + (err instanceof Error ? err.message : "读取失败"));
      return null;
    }
  }
  const calendar = await request("/market-info", "Nasdaq 交易日");
  const session = usSession(calendar?.data, now);
  if (!session) {
    result.errors.push("Nasdaq 最近已完成的常规交易日无法确认");
    return result;
  }
  const { day, usRegularCloseLocal } = session;
  result.sessionDay = day;
  result.usRegularCloseLocal = usRegularCloseLocal;
  const entries = [...(catalog instanceof Map ? catalog : Object.entries(catalog))]
    .filter(([, item]) => item.region === "US" && !item.name.includes("主题合约"));
  let cache = sessionCaches.get(fetchJson);
  if (cache?.day !== day) {
    cache = { day, prices: new Map(), pending: new Map() };
    sessionCaches.set(fetchJson, cache);
  }
  const listedSymbol = (canonical) => canonical === "BRKB" ? "BRK/B" : canonical;
  const missing = entries.map(([symbol]) => symbol).filter((symbol) => !cache.prices.has(listedSymbol(symbol)));
  if (loadPublishedCloses && missing.length) {
    try {
      // The caller verifies the producer's daily-bar provenance and exact session before supplying a map.
      const published = await loadPublishedCloses(day);
      for (const canonical of missing) {
        const close = published?.get(canonical);
        if (Number.isFinite(close) && close > 0) cache.prices.set(listedSymbol(canonical), close);
      }
    } catch {
      // Unavailable published references are fetched directly from Nasdaq below.
    }
  }
  const needed = [];
  for (const [canonical] of entries) {
    const symbol = listedSymbol(canonical);
    if (cache.prices.has(symbol)) result.closes.set(canonical, cache.prices.get(symbol));
    else needed.push(canonical);
  }
  let stocks = null;
  let etfs = null;
  if (needed.length) {
    [stocks, etfs] = await Promise.all([
      request("/screener/stocks?tableonly=true&limit=10000", "Nasdaq 股票名单"),
      request("/screener/etf?tableonly=true&limit=10000&download=true", "Nasdaq ETF 名单"),
    ]);
  }
  // Screeners identify listed instruments. Their last-sale fields can differ from the regular close.
  const stockRows = stocks?.data?.table?.rows;
  const etfRows = etfs?.data?.data?.rows;
  if (needed.length && !Array.isArray(stockRows)) result.errors.push("Nasdaq 股票名单不可用");
  if (needed.length && !Array.isArray(etfRows)) result.errors.push("Nasdaq ETF 名单不可用");
  const stockSymbols = new Set((Array.isArray(stockRows) ? stockRows : []).map((row) => row?.symbol));
  const etfSymbols = new Set((Array.isArray(etfRows) ? etfRows : []).map((row) => row?.symbol));

  const start = new Date(Date.parse(day) - 7 * DAY).toISOString().slice(0, 10);
  async function loadBar(symbol, assetClass) {
    // Nasdaq uses a dot in the history URL but returns BRK/B as the symbol in its dated rows.
    const code = encodeURIComponent(symbol.replaceAll("/", "."));
    const params = new URLSearchParams({ assetclass: assetClass, fromdate: start, todate: day, limit: "8" });
    const payload = await fetchJson(API + "/quote/" + code + "/historical?" + params, { headers: HEADERS });
    const close = historicalClose(payload, day, symbol);
    if (close === null) throw new Error("缺少 " + day + " 的常规收盘价");
    cache.prices.set(symbol, close);
    return close;
  }

  const queue = needed.values();
  await Promise.all(Array.from({ length: Math.min(4, needed.length) }, async () => {
    for (const canonical of queue) {
      const symbol = listedSymbol(canonical);
      if (cache.prices.has(symbol)) {
        result.closes.set(canonical, cache.prices.get(symbol));
        continue;
      }
      const assetClass = etfSymbols.has(symbol) ? "etf" : stockSymbols.has(symbol) ? "stocks" : null;
      if (!assetClass) continue;
      if (!cache.pending.has(symbol)) {
        cache.pending.set(symbol, loadBar(symbol, assetClass).finally(() => cache.pending.delete(symbol)));
      }
      try {
        result.closes.set(canonical, await cache.pending.get(symbol));
      } catch (err) {
        result.errors.push("Nasdaq " + symbol + ": " + (err instanceof Error ? err.message : "读取失败"));
      }
    }
  }));
  for (const symbol of result.closes.keys()) result.sources.set(symbol, "Nasdaq");
  if (result.closes.size) result.asOf = "Nasdaq " + day;
  return result;
}
