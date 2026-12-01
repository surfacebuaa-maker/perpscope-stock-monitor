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
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const DAY = 86_400_000;
const etfCache = new WeakMap();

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

function stockSourceDay(asOf) {
  const parts = /^Last price as of ([A-Za-z]{3}) (\d{1,2}), (\d{4})$/.exec(asOf);
  if (!parts) return null;
  const month = MONTHS.indexOf(parts[1]) + 1;
  return isoDay(parts[3] + "-" + String(month).padStart(2, "0") + "-" + parts[2].padStart(2, "0"));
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

export async function fetchUsCloses({ catalog, fetchJson, now = Date.now() }) {
  const result = { closes: new Map(), sources: new Map(), asOf: null, usRegularCloseLocal: null, errors: [] };
  async function request(path, label) {
    try {
      return await fetchJson(API + path, { headers: HEADERS });
    } catch (err) {
      result.errors.push(label + ": " + (err instanceof Error ? err.message : "读取失败"));
      return null;
    }
  }
  const [calendar, stocks, etfs] = await Promise.all([
    request("/market-info", "Nasdaq 交易日"),
    // The download format omits the stock screener's own as-of date.
    request("/screener/stocks?tableonly=true&limit=10000", "Nasdaq 股票收盘价"),
    request("/screener/etf?tableonly=true&limit=10000&download=true", "Nasdaq ETF 名单"),
  ]);
  const session = usSession(calendar?.data, now);
  if (!session) {
    result.errors.push("Nasdaq 最近已完成的常规交易日无法确认");
    return result;
  }
  const { day, usRegularCloseLocal } = session;
  result.usRegularCloseLocal = usRegularCloseLocal;
  const entries = [...(catalog instanceof Map ? catalog : Object.entries(catalog))]
    .filter(([, item]) => item.region === "US" && !item.name.includes("主题合约"));
  const stockPrices = new Map();
  if (stockSourceDay(stocks?.data?.asof) === day && Array.isArray(stocks?.data?.table?.rows)) {
    for (const row of stocks.data.table.rows) stockPrices.set(row.symbol, price(row.lastsale));
  } else {
    result.errors.push("Nasdaq 股票筛选器缺少 " + day + " 的常规收盘价");
  }
  const etfRows = etfs?.data?.data?.rows;
  if (!Array.isArray(etfRows)) result.errors.push("Nasdaq ETF 名单不可用");
  const etfSymbols = new Set((Array.isArray(etfRows) ? etfRows : []).map((row) => row.symbol));
  const wantedEtfs = [];
  for (const [canonical] of entries) {
    const symbol = canonical === "BRKB" ? "BRK/B" : canonical;
    if (etfSymbols.has(symbol)) wantedEtfs.push(symbol);
    else if (stockPrices.get(symbol)) result.closes.set(canonical, stockPrices.get(symbol));
  }
  // ETF screener lastSalePrice includes extended hours. Only the dated daily bar is a regular close.
  let cache = etfCache.get(fetchJson);
  if (cache?.day !== day) {
    cache = { day, prices: new Map() };
    etfCache.set(fetchJson, cache);
  }
  const start = new Date(Date.parse(day) - 7 * DAY).toISOString().slice(0, 10);
  const queue = wantedEtfs.values();
  await Promise.all(Array.from({ length: Math.min(4, wantedEtfs.length) }, async () => {
    for (const symbol of queue) {
      if (!cache.prices.has(symbol)) {
        const params = new URLSearchParams({ assetclass: "etf", fromdate: start, todate: day, limit: "8" });
        const payload = await request("/quote/" + encodeURIComponent(symbol) + "/historical?" + params, "Nasdaq ETF " + symbol);
        const close = historicalClose(payload, day, symbol);
        if (close) cache.prices.set(symbol, close);
        else if (payload) result.errors.push("Nasdaq ETF " + symbol + " 缺少 " + day + " 的常规收盘价");
      }
      if (cache.prices.has(symbol)) result.closes.set(symbol, cache.prices.get(symbol));
    }
  }));
  for (const symbol of result.closes.keys()) result.sources.set(symbol, "Nasdaq");
  if (result.closes.size) result.asOf = "Nasdaq " + day;
  return result;
}
