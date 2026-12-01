import assert from "node:assert/strict";
import test from "node:test";
import { fetchUsCloses, lastCompletedUsSession } from "../lib/us-close.mjs";
import { publishedUsHistory, US_HISTORY_METHOD } from "../lib/published-us-history.mjs";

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

function setup({ historyOverrides = {}, info = calendar } = {}) {
  const symbols = ["BE", "BRKB", "SPY", "QQQ", "THEME", "UNKNOWN"];
  const catalog = new Map(symbols.map((symbol) => [symbol, { region: "US", name: symbol === "THEME" ? "主题合约" : symbol }]));
  const histories = [];
  const rows = { BE: "$192.42", "BRK.B": "$574.12", SPY: "732.92", QQQ: "658.15" };
  async function fetchJson(url) {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path.endsWith("/market-info")) return { data: info };
    if (path.endsWith("/screener/stocks")) return { data: { asof: "Last price as of Nov 30, 2026", table: { rows: [
      { symbol: "BE", lastsale: "$193.58" }, { symbol: "BRK/B", lastsale: "$573.89" }, { symbol: "THEME", lastsale: "$999" },
    ] } } };
    if (path.endsWith("/screener/etf")) return { data: { dataAsOf: "11/30/2026 7:59:00 PM", data: { rows: [
      ...["SPY", "QQQ", "UNWATCHED", "THEME"].map((symbol) => ({ symbol, lastSalePrice: "$731.66", netChange: "3.34" })),
    ] } } };
    const code = path.split("/").at(-2);
    histories.push(code);
    if (parsed.searchParams.get("todate") === "2026-12-01") return { data: { symbol: code, tradesTable: { rows: [] } } };
    assert.equal(parsed.searchParams.get("todate"), "2026-11-30");
    assert.equal(parsed.searchParams.get("assetclass"), ["SPY", "QQQ"].includes(code) ? "etf" : "stocks");
    const overrides = historyOverrides[code] ?? {};
    if (overrides.error) throw Error("HTTP 503");
    return { data: { symbol: overrides.symbol ?? (code === "BRK.B" ? "BRK/B" : code), tradesTable: { rows: [
      { date: "12/01/2026", close: "999.00" },
      { date: overrides.date ?? "11/30/2026", close: overrides.close ?? rows[code] },
      { date: "11/27/2026", close: "728.32" },
    ] } } };
  }
  return { catalog, fetchJson, histories, now };
}

test("uses dated regular history for both stocks and ETFs, preserving share-class identity", async () => {
  const options = setup();
  for (let i = 0; i < 2; i++) {
    const result = await fetchUsCloses(options);
    assert.deepEqual(Object.fromEntries(result.closes), { BE: 192.42, BRKB: 574.12, SPY: 732.92, QQQ: 658.15 });
    assert.equal(result.asOf, "Nasdaq 2026-11-30");
    assert.equal(result.sessionDay, "2026-11-30");
    assert.equal(result.usRegularCloseLocal, "2026-12-01T16:00:00");
    assert.equal(result.sources.get("QQQ"), "Nasdaq");
    assert.deepEqual(result.errors, []);
  }
  assert.deepEqual(options.histories.sort(), ["BE", "BRK.B", "QQQ", "SPY"]);
});

test("rejects stale/future or malformed bars and wrong share classes despite a valid screener last sale", async () => {
  for (const overrides of [{ date: "11/27/2026" }, { date: "12/01/2026" }, { close: "N/A" }, { close: 0 }, { symbol: "BRK/A" }]) {
    const opts = setup({ historyOverrides: { BE: overrides, SPY: overrides, "BRK.B": overrides } });
    const result = await fetchUsCloses(opts);
    assert.deepEqual([...result.closes.keys()], ["QQQ"]);
    assert.ok(result.errors.length);
  }
});

test("isolates and retries failed symbols; verified closes are shared across simultaneous calls", async () => {
  const historyOverrides = { QQQ: { error: true }, BE: { date: "11/27/2026" } };
  const options = setup({ historyOverrides });
  const [partial, same] = await Promise.all([fetchUsCloses(options), fetchUsCloses(options)]);
  assert.deepEqual(partial.closes, same.closes);
  assert.equal(partial.closes.get("SPY"), 732.92);
  assert.ok(partial.errors.some((err) => err.includes("QQQ")));
  assert.equal(options.histories.filter((s) => s === "SPY").length, 1);
  options.histories.length = 0;
  delete historyOverrides.QQQ;
  delete historyOverrides.BE;
  const repaired = await fetchUsCloses(options);
  assert.equal(repaired.closes.get("BE"), 192.42);
  assert.equal(repaired.closes.get("QQQ"), 658.15);
  assert.deepEqual(options.histories.sort(), ["BE", "QQQ"]);
  const unavailable = await fetchUsCloses(setup({ info: null }));
  assert.equal(unavailable.asOf, null);
  assert.equal(unavailable.sessionDay, null);
  assert.equal(unavailable.closes.size, 0);
});

test("uses eligible same-session published closes and independently requests any missing daily bars", async () => {
  const options = setup();
  options.loadPublishedCloses = async (day) => {
    assert.equal(day, "2026-11-30");
    return new Map([["BRKB", 574.12], ["BE", 192.42], ["SPY", NaN], ["QQQ", -1], ["UNWATCHED", 10], ["THEME", 100]]);
  };
  const result = await fetchUsCloses(options);
  assert.deepEqual(options.histories.sort(), ["QQQ", "SPY"]);
  assert.deepEqual(Object.fromEntries(result.closes), { BE: 192.42, BRKB: 574.12, SPY: 732.92, QQQ: 658.15 });
  assert.equal(result.sessionDay, "2026-11-30");
  assert.equal(result.asOf, "Nasdaq 2026-11-30");
  const fallback = setup();
  fallback.loadPublishedCloses = async () => { throw Error("unverified snapshot"); };
  assert.equal((await fetchUsCloses(fallback)).closes.get("BE"), 192.42);
  assert.deepEqual(fallback.histories.sort(), ["BE", "BRK.B", "QQQ", "SPY"]);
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

test("drops cached official closes when the regular session finishes", async () => {
  const options = setup();
  options.catalog = { BE: { region: "US", name: "Bloom Energy" } };
  options.loadPublishedCloses = async (day) => day === "2026-11-30" ? new Map([["BE", 192.42]]) : new Map();
  const first = await fetchUsCloses(options);
  assert.equal(first.closes.get("BE"), 192.42);
  assert.deepEqual(options.histories, []);
  // The new day is not yet published and the data source has no matching regular close.
  const after = await fetchUsCloses({ ...options, now: Date.parse("2026-12-01T22:00Z") });
  assert.equal(after.sessionDay, "2026-12-01");
  assert.equal(after.closes.has("BE"), false);
  assert.equal(after.asOf, null);
  assert.deepEqual(options.histories, ["BE"]);
});

test("only dated daily-bar publications seed the next collector and republishes cannot extend verification", async () => {
  const now = Date.parse("2026-12-01T17:20:00Z");
  const day = "2026-11-30";
  const proof = { method: US_HISTORY_METHOD, sessionDay: day, verifiedAt: now - 10_000 };
  const data = {
    stockCatalog: { BE: { region: "US" }, SKHYNIX: { region: "KR" }, NVDA: { region: "US" } },
    unifiedCloses: { BE: 192.42, SKHYNIX: 100, NVDA: -1 },
  };
  const makeHistory = (usCloseHistory) => publishedUsHistory(async () => ({ ...data, usCloseHistory }), now);
  const valid = makeHistory(proof);
  assert.deepEqual([...await valid.load(day)], [["BE", 192.42]]);
  assert.equal(valid.verifiedAt, proof.verifiedAt);
  for (const invalid of [undefined, { ...proof, method: "screener" }, { ...proof, sessionDay: "2026-11-27" },
    { ...proof, verifiedAt: now - 4 * 3600_000 }, { ...proof, verifiedAt: now + 1000 }]) {
    assert.equal((await makeHistory(invalid).load(day)).size, 0);
  }
});
