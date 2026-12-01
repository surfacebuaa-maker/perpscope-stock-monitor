import assert from "node:assert/strict";
import test from "node:test";
import { fetchUsCloses, lastCompletedUsSession } from "../lib/us-close.mjs";

const tradingDay = (day, previous, end = "16:00:00") => ({
  clndr_dt: day + "T00:00:00", isBusinessDay: true, trade_Date: day + "T00:00:00",
  closeRaw: day + "T" + end, prevTrdDTRaw: previous + "T00:00:00",
});
const calendar = tradingDay("2026-12-01", "2026-11-30");
const now = Date.parse("2026-12-01T17:11:29Z");

test("uses the last completed regular session in New York, including premarket, the closing bell and DST", () => {
  for (const instant of ["2026-12-01T05:01Z", "2026-12-01T17:11Z", "2026-12-01T20:59:59Z"]) {
    assert.equal(lastCompletedUsSession(calendar, Date.parse(instant)), "2026-11-30");
  }
  assert.equal(lastCompletedUsSession(calendar, Date.parse("2026-12-01T21:00Z")), "2026-12-01");
  assert.equal(lastCompletedUsSession(calendar, Date.parse("2026-12-02T01:11Z")), "2026-12-01");
  const july = tradingDay("2026-07-06", "2026-07-02");
  assert.equal(lastCompletedUsSession(july, Date.parse("2026-07-06T20:00Z")), "2026-07-06");
});

test("uses actual holiday and early-close schedule including a long weekend", () => {
  const friday = tradingDay("2026-11-27", "2026-11-25", "13:00:00");
  assert.equal(lastCompletedUsSession(friday, Date.parse("2026-11-27T17:59Z")), "2026-11-25");
  assert.equal(lastCompletedUsSession(friday, Date.parse("2026-11-27T18:00Z")), "2026-11-27");
  for (const [day, previous] of [["2026-11-26", "2026-11-25"], ["2026-11-29", "2026-11-27"]]) {
    const holiday = { ...tradingDay(day, previous), isBusinessDay: false, closeRaw: null };
    assert.equal(lastCompletedUsSession(holiday, Date.parse(day + "T23:00Z")), previous);
  }
});

test("rejects missing, malformed, stale and future calendar data", () => {
  for (const info of [null, {}, { ...calendar, clndr_dt: "2026-11-30T00:00:00" }, { ...calendar, closeRaw: "2026-12-01T25:00:01" },
    tradingDay("2026-12-01", "2026-11-22"), tradingDay("2026-12-01", "2026-12-02"), tradingDay("2026-12-01", "2026-11-31")]) {
    assert.equal(lastCompletedUsSession(info, now), null);
  }
});

function setup({ stockDate = "Last price as of Nov 30, 2026", historyDate = "11/30/2026", info = calendar, etfFail = false } = {}) {
  const symbols = ["TSLA", "BRKB", "SPY", "QQQ", "THEME", "UNKNOWN"];
  const catalog = new Map(symbols.map((symbol) => [symbol, { region: "US", name: symbol === "THEME" ? "主题合约" : symbol }]));
  const histories = [];
  async function fetchJson(url) {
    const path = new URL(url).pathname;
    if (path.endsWith("/market-info")) return { data: info };
    if (path.endsWith("/screener/stocks")) return { data: { asof: stockDate, table: { rows: [
      { symbol: "TSLA", lastsale: "$413.73", netchange: "13.73" },
      { symbol: "BRK/B", lastsale: "$573.89" }, { symbol: "THEME", lastsale: "$999" },
    ] } } };
    if (path.endsWith("/screener/etf")) return { data: { dataAsOf: "11/30/2026 7:59:00 PM", data: { rows: [
      ...["SPY", "QQQ", "UNWATCHED", "THEME"].map((symbol) => ({ symbol, lastSalePrice: "$731.66", netChange: "3.34" })),
    ] } } };
    const symbol = path.split("/").at(-2);
    histories.push(symbol);
    assert.equal(new URL(url).searchParams.get("todate"), "2026-11-30");
    if (etfFail && symbol === "QQQ") throw Error("HTTP 503");
    return { data: { symbol, tradesTable: { rows: [
      { date: "12/01/2026", close: "999.00" },
      { date: historyDate, close: symbol === "SPY" ? "732.92" : "658.15" },
      { date: "11/27/2026", close: "728.32" },
    ] } } };
  }
  return { catalog, fetchJson, histories, now };
}

test("uses dated stock prices and ETF regular bars, preserving aliases and excluding themes", async () => {
  const options = setup();
  for (let i = 0; i < 2; i++) {
    const result = await fetchUsCloses(options);
    assert.deepEqual(Object.fromEntries(result.closes), { TSLA: 413.73, BRKB: 573.89, SPY: 732.92, QQQ: 658.15 });
    assert.equal(result.asOf, "Nasdaq 2026-11-30");
    assert.equal(result.usRegularCloseLocal, "2026-12-01T16:00:00");
    assert.equal(result.sources.get("QQQ"), "Nasdaq");
    assert.deepEqual(result.errors, []);
  }
  assert.deepEqual(options.histories.sort(), ["QQQ", "SPY"]);
});

test("an independently missing, stale or future stock date cannot borrow the ETF timestamp", async () => {
  for (const stockDate of [null, "bogus", "Last price as of Nov 27, 2026", "Last price as of Dec 1, 2026"]) {
    const result = await fetchUsCloses(setup({ stockDate }));
    assert.equal(result.closes.has("TSLA"), false);
    assert.equal(result.closes.get("SPY"), 732.92);
    assert.ok(result.errors.length);
  }
});

test("requires the exact ETF day and isolates a single ETF failure", async () => {
  const stale = await fetchUsCloses(setup({ historyDate: "11/25/2026" }));
  assert.equal(stale.closes.has("SPY"), false);
  assert.equal(stale.closes.get("TSLA"), 413.73);
  const partial = await fetchUsCloses(setup({ etfFail: true }));
  assert.equal(partial.closes.get("SPY"), 732.92);
  assert.equal(partial.closes.has("QQQ"), false);
  assert.ok(partial.errors.some((error) => error.includes("QQQ")));
  const unavailable = await fetchUsCloses(setup({ info: null }));
  assert.equal(unavailable.asOf, null);
  assert.equal(unavailable.closes.size, 0);
});

test("exposes only a verified, upcoming New York close time, including short sessions", async () => {
  const friday = tradingDay("2026-11-27", "2026-11-25", "13:00:00");
  const source = { fetchJson: async (url) => url.endsWith("/market-info") ? { data: friday } : null, catalog: {} };
  const before = await fetchUsCloses({ ...source, now: Date.parse("2026-11-27T17:59Z") });
  assert.equal(before.usRegularCloseLocal, "2026-11-27T13:00:00");
  for (const now of [Date.parse("2026-11-27T18:00Z"), Date.parse("2026-11-28T17:00Z")]) {
    assert.equal((await fetchUsCloses({ ...source, now })).usRegularCloseLocal, null);
  }
});
