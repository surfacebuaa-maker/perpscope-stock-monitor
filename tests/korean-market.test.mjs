import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  fetchKoreanCloses,
  koreanCloseInUsd,
  selectLastCompletedKoreanClose,
} from "../lib/korean-market.mjs";
import { activeHyperliquidMarkets } from "../lib/hyperliquid-market.mjs";

// KRX daily prices published by Naver for 005930 on 2026-12-01.
const stockRows = [
  { tradingDateKst: "2026-12-01", regularMarketClosingPrice: "193200", closingPrice: "194800", tradingVolume: "17769978" },
  { tradingDateKst: "2026-11-30", regularMarketClosingPrice: "191700", closingPrice: "191100", tradingVolume: "24506445" },
];
const fxQuote = { calcPrice: "1328.2", localTradedAt: "2026-12-02T02:35:04+09:00", degreeCount: 722 };

function calendarFor(date, closeTime, nextOpen) {
  const close = `${date}T${closeTime}:00+09:00`;
  const open = `${date}T09:00:00+09:00`;
  return { exchanges: [{ exchange: "krx", markets: [{
    marketType: "KOSPI", stockType: "stock", tradeBaseAt: date, sessions: [
      { marketStatusDetailType: "open", marketSessionType: "regularMarket", openAt: open, closeAt: close },
      { marketStatusDetailType: "close", marketSessionType: "afterMarket", openAt: close, closeAt: nextOpen },
    ],
  }] }] };
}

const regularCalendar = calendarFor("2026-12-01", "15:30", "2026-12-02T08:00:00+09:00");
async function collect({ now = "2026-12-02T02:35:05+09:00", calendar = regularCalendar,
  rows = { "005930": stockRows }, indexDates, fx = fxQuote } = {}) {
  const catalog = Object.fromEntries(Object.keys(rows).map((code) => [code, { region: "KR", referenceSymbol: code }]));
  async function fetchJson(url) {
    if (url.includes("/marketIndex/productDetail")) return { result: fx };
    if (url.endsWith("/exchanges/sessions?exchanges=krx")) return calendar;
    if (url.includes("/index/KOSPI/price")) {
      assert.ok(indexDates);
      return indexDates.map((day) => ({ localTradedAt: day }));
    }
    const code = new URL(url).pathname.match(/^\/api\/stockSecurity\/items\/v2\/domestic\/(\d{6})\/daily-prices\/paged$/)?.[1];
    assert.ok(Object.hasOwn(rows, code), url);
    return { items: rows[code] };
  }
  return fetchKoreanCloses({ catalog, fetchJson, now: Date.parse(now) });
}

test("uses the dated KRX regular field and the same auditable FX quote for the USD reference", async () => {
  const result = await collect();
  assert.equal(result.closes.get("005930"), 193_200 / 1328.2);
  assert.equal(result.sources.get("005930"), "KRX · USD/KRW");
  assert.deepEqual(result.reference, {
    nativeCloses: { "005930": { date: "2026-12-01", close: 193_200 } },
    usdKrw: 1328.2, fxAsOf: fxQuote.localTradedAt, fxRound: 722,
    fxSource: "Hana Bank · Naver Pay Securities", regularCloseAt: "2026-12-01T15:30:00+09:00",
    calendarThrough: "2026-12-01T23:00:00.000Z",
  });
  assert.deepEqual(result.errors, []);
});

test("uses the previous exchange trading date during a delayed regular session", async () => {
  const calendar = calendarFor("2026-11-19", "16:30", "2026-11-20T08:00:00+09:00");
  const rows = { "005930": [
    { tradingDateKst: "2026-11-19", regularMarketClosingPrice: "193000", tradingVolume: "10" },
    { tradingDateKst: "2026-11-18", regularMarketClosingPrice: "180000", tradingVolume: "11" },
  ] };
  const before = await collect({ calendar, rows, now: "2026-11-19T15:45:00+09:00", indexDates: ["2026-11-19", "2026-11-18"] });
  assert.deepEqual(before.reference.nativeCloses["005930"], { date: "2026-11-18", close: 180_000 });
  assert.equal(before.reference.regularCloseAt, "2026-11-19T16:30:00+09:00");
  const after = await collect({ calendar, rows, now: "2026-11-19T16:31:00+09:00" });
  assert.deepEqual(after.reference.nativeCloses["005930"], { date: "2026-11-19", close: 193_000 });
});

test("uses the completed Friday close through a weekend but refuses an expired calendar", async () => {
  const calendar = calendarFor("2026-11-27", "15:30", "2026-11-30T08:00:00+09:00");
  const rows = { "005930": [{ tradingDateKst: "2026-11-27", regularMarketClosingPrice: "179100", tradingVolume: "14441255" }] };
  const sunday = await collect({ calendar, rows, now: "2026-11-29T15:45:00+09:00" });
  assert.equal(sunday.reference.nativeCloses["005930"].date, "2026-11-27");
  const expired = await collect({ calendar, rows, now: "2026-11-30T10:00:00+09:00" });
  assert.equal(expired.reference, null);
  assert.match(expired.errors.join(" "), /日历/);
});

test("excludes missing, suspended and stale stocks without mixing dates or using aftermarket prices", async () => {
  const rows = {
    "005930": stockRows,
    "000660": stockRows.slice(1),
    "005380": [{ ...stockRows[0], tradingVolume: "0" }],
    "035420": [{ ...stockRows[0], regularMarketClosingPrice: null }, stockRows[1]],
  };
  const result = await collect({ rows });
  assert.deepEqual([...result.closes.keys()], ["005930"]);
  assert.deepEqual(Object.keys(result.reference.nativeCloses), ["005930"]);
  assert.equal(result.errors.length, 3);
  assert.equal(selectLastCompletedKoreanClose([{ closePrice: "194800", localTradedAt: "2026-12-01" }], "2026-12-01"), null);
});

test("requires the FX quote's as-of time and records an unavailable notice round as null", async () => {
  const missingTime = await collect({ fx: { calcPrice: "1328.2" } });
  assert.equal(missingTime.closes.size, 0);
  assert.equal(missingTime.reference, null);
  assert.match(missingTime.errors.join(" "), /汇率/);
  const missingRound = await collect({ fx: { ...fxQuote, degreeCount: 0 } });
  assert.equal(missingRound.reference.fxRound, null);
});

test("converts the native KRW close into the USDT contract price scale", () => {
  assert.equal(koreanCloseInUsd(79_200, 1_418.5), 79_200 / 1_418.5);
});

test("the stock catalog includes both Bitget Doosan contracts", async () => {
  const source = await readFile(new URL("../lib/stock-catalog.ts", import.meta.url), "utf8");
  assert.match(source, /DOOSBOT:\s*"454910"/);
  assert.match(source, /DOOSENER:\s*"034020"/);
});

test("the stock catalog includes the missing Gate Korean contracts", async () => {
  const source = await readFile(new URL("../lib/stock-catalog.ts", import.meta.url), "utf8");
  assert.match(source, /SKSQUARE:\s*"402340"/);
  assert.match(source, /HPSP:\s*"403870"/);
  assert.match(source, /JUSUNG:\s*"036930"/);
});

test("the GitHub Pages collector refreshes Gate without a Sites rebuild", async () => {
  const source = await readFile(new URL("../scripts/collect-pages.mjs", import.meta.url), "utf8");
  assert.match(source, /api\.gateio\.ws\/api\/v4\/futures\/usdt\/contracts/);
  assert.match(source, /api\.gateio\.ws\/api\/v4\/futures\/usdt\/tickers/);
  assert.match(source, /\["binance", "bitget", "gate"\]/);
});

test("ignores delisted Hyperliquid markets that still expose a mark price", () => {
  const markets = activeHyperliquidMarkets([
    {
      universe: [
        { name: "km:BMNR", isDelisted: true },
        { name: "xyz:NVDA" },
      ],
    },
    [
      { markPx: "15.749", dayNtlVlm: "0.0" },
      { markPx: "175.25", dayNtlVlm: "12345.67" },
    ],
  ]);

  assert.deepEqual(markets, [
    { name: "xyz:NVDA", price: 175.25, volume: 12345.67 },
  ]);
});

test("the stock catalog includes instruments launched after the last sync", async () => {
  const source = await readFile(new URL("../lib/stock-catalog.ts", import.meta.url), "utf8");
  const catalogSymbols = new Set(source.match(/const US_SYMBOLS = `([\s\S]*?)`/)?.[1].trim().split(/\s+/) ?? []);
  const symbols = [
    "GDX", "NET", "VST", "SHOP", "LYTE", "FUTU", "JD", "OUST", "ISRG", "ADI", "PDD",
    "MOONSHOT", "DDOG", "ANET", "CXMT", "UNITREE", "MRNA", "TEM", "MRK", "MNST", "PURR",
  ];

  for (const symbol of symbols) {
    assert.ok(catalogSymbols.has(symbol), `${symbol} is missing from US_SYMBOLS`);
  }
});
