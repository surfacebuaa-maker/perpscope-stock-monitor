const NAVER_HEADERS = {
  "accept-language": "ko-KR,ko;q=0.9,en;q=0.8",
  referer: "https://stock.naver.com/",
  "user-agent": "Mozilla/5.0",
};
const NAVER_STOCK_API = "https://stock.naver.com/api/stockSecurity";
const FX_URL = "https://m.stock.naver.com/front-api/marketIndex/productDetail?category=exchange&reutersCode=FX_USDKRW";
const KOSPI_DATES_URL = "https://m.stock.naver.com/api/index/KOSPI/price?pageSize=3&page=1";
const SEOUL_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\+09:00$/;
const TRADE_DATE = /^\d{4}-\d{2}-\d{2}$/;

function marketNumber(value) {
  const parsed = Number(String(value ?? "").replaceAll(",", "").trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

async function regularSession(fetchJson, now) {
  const calendar = await fetchJson(`${NAVER_STOCK_API}/exchanges/sessions?exchanges=krx`, { headers: NAVER_HEADERS });
  const exchange = calendar?.exchanges?.find((item) => item.exchange === "krx");
  const market = exchange?.markets?.find((item) => item.marketType === "KOSPI" && item.stockType === "stock");
  const sessions = market?.sessions ?? [];
  const open = sessions.find((s) => s.marketSessionType === "regularMarket" && s.marketStatusDetailType === "open");
  const date = market?.tradeBaseAt;
  const closeAt = open?.closeAt;

  // The last entry can extend overnight or over a holiday. Reject an expired calendar.
  if (!TRADE_DATE.test(date) || !SEOUL_TIMESTAMP.test(closeAt) || closeAt.slice(0, 10) !== date ||
      !sessions.some((s) => Date.parse(s.openAt) <= now && now < Date.parse(s.closeAt))) {
    throw new Error("KRX 未提供覆盖当前时刻的交易日历");
  }
  const calendarThrough = new Date(Math.max(...sessions.map((s) => Date.parse(s.closeAt)).filter(Number.isFinite))).toISOString();
  if (now >= Date.parse(closeAt)) return { date, closeAt, calendarThrough };

  // The regular session is still ahead or in progress. Use the exchange index for the
  // previous trading date so a suspended stock cannot silently contribute an older close.
  const indexRows = await fetchJson(KOSPI_DATES_URL, { headers: NAVER_HEADERS });
  const previous = (Array.isArray(indexRows) ? indexRows : [])
    .map((row) => row?.localTradedAt)
    .filter((day) => TRADE_DATE.test(day) && day < date)
    .sort().at(-1);
  if (!previous) throw new Error("KOSPI 未提供上一交易日");
  return { date: previous, closeAt, calendarThrough };
}

export function selectLastCompletedKoreanClose(rows, date) {
  const row = (Array.isArray(rows) ? rows : []).find((item) => item?.tradingDateKst === date);
  // Naver's closingPrice includes KRX after-hours trades. The official daily table has
  // a separate regular close; missing data or a zero-volume suspension has no benchmark.
  const close = marketNumber(row?.regularMarketClosingPrice);
  return TRADE_DATE.test(date) && close > 0 && marketNumber(row?.tradingVolume) > 0 ? { date, close } : null;
}

export function koreanCloseInUsd(closeKrw, usdKrw) {
  if (!(closeKrw > 0) || !(usdKrw > 0)) return null;
  return closeKrw / usdKrw;
}

async function attempt(label, task) {
  try {
    return { value: await task, error: null };
  } catch (error) {
    return { value: null, error: `${label}: ${error instanceof Error ? error.message : "读取失败"}` };
  }
}

export async function fetchKoreanCloses({ catalog, fetchJson, now = Date.now() }) {
  const entries = catalog instanceof Map ? [...catalog.entries()] : Object.entries(catalog ?? {});
  const koreanStocks = entries.filter(([, item]) => item?.region === "KR" && item?.referenceSymbol);
  const [fx, session] = await Promise.all([
    attempt("USD/KRW 汇率", fetchJson(FX_URL, { headers: NAVER_HEADERS })),
    attempt("KRX 交易日", regularSession(fetchJson, now)),
  ]);
  const errors = [fx.error, session.error].filter(Boolean);
  const fxResult = fx.value?.result;
  const rate = marketNumber(fxResult?.calcPrice) || marketNumber(fxResult?.closePrice);
  const fxAsOf = fxResult?.localTradedAt;
  const validFx = rate > 0 && SEOUL_TIMESTAMP.test(fxAsOf) && Number.isFinite(Date.parse(fxAsOf));
  const usdKrw = validFx ? rate : null;
  const closes = new Map();
  const sources = new Map();
  if (!validFx && !fx.error) errors.push("USD/KRW 汇率: 缺少有效汇率或报价时间");
  if (!session.value || !validFx) return { closes, sources, asOf: null, usdKrw, reference: null, errors };

  const { date, closeAt, calendarThrough } = session.value;
  const results = await Promise.all(koreanStocks.map(async ([symbol, item]) => {
    const url = `${NAVER_STOCK_API}/items/v2/domestic/${item.referenceSymbol}/daily-prices/paged?size=3&index=0`;
    const result = await attempt(`KRX ${symbol}`, fetchJson(url, { headers: NAVER_HEADERS }));
    return { symbol, result };
  }));

  const nativeCloses = {};
  for (const { symbol, result } of results) {
    const selected = selectLastCompletedKoreanClose(result.value?.items, date);
    if (!selected) {
      errors.push(result.error ?? `KRX ${symbol}: ${date} 暂无有效常规收盘价`);
      continue;
    }
    nativeCloses[symbol] = selected;
    closes.set(symbol, koreanCloseInUsd(selected.close, usdKrw));
    sources.set(symbol, "KRX · USD/KRW");
  }

  const round = marketNumber(fxResult.degreeCount);
  return {
    closes,
    sources,
    asOf: closes.size ? `KRX ${date} · USD/KRW ${fxAsOf.slice(0, 16)}` : null,
    usdKrw,
    reference: closes.size ? {
      usdKrw,
      fxAsOf,
      fxRound: Number.isSafeInteger(round) && round > 0 ? round : null,
      fxSource: "Hana Bank · Naver Pay Securities",
      regularCloseAt: closeAt,
      calendarThrough,
      nativeCloses,
    } : null,
    errors,
  };
}
