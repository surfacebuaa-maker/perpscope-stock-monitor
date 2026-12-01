import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";

const script = await readFile(new URL("../github-pages/app.js", import.meta.url), "utf8");
const ts = Date.parse;

function snapshot(at, open = false) {
  return {
    generatedAt: ts(at), market: { open }, rows: [], errors: ["Binance: HTTP 451"],
    stockCatalog: { AAPL: { region: "US", name: "Apple" }, SAMSUNG: { region: "KR", name: "三星" } },
    unifiedCloses: { AAPL: 80, SAMSUNG: 50 },
  };
}

async function browser(published, at) {
  let now = ts(at);
  let publishedData = published;
  let quoteTime = now;
  const requests = [], timers = new Map(), elements = new Map();
  const element = (selector) => {
    if (!elements.has(selector)) elements.set(selector, {
      classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {},
      querySelector: (child) => element(selector + " " + child),
    });
    return elements.get(selector);
  };
  const symbols = ["AAPL", "SAMSUNG"];
  const context = vm.createContext({
    AbortSignal,
    Date: class extends Date { static now() { return now; } },
    document: { querySelector: element, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem() {} },
    setInterval: (callback, interval) => timers.set(interval, callback),
    fetch: async (url) => {
      requests.push(url);
      if (url.startsWith("./data.json")) {
        if (!publishedData) return { ok: false, status: 503 };
        return { ok: true, json: async () => structuredClone(publishedData) };
      }
      if (url.endsWith("exchangeInfo")) return { ok: true, json: async () => ({ symbols: symbols.map((s, i) => ({
        symbol: s + "USDT", baseAsset: s, underlyingType: i ? "KR_EQUITY" : "EQUITY",
        contractType: "TRADIFI_PERPETUAL", status: "TRADING",
      })) }) };
      assert.ok(url.endsWith("premiumIndex"));
      return { ok: true, json: async () => symbols.map((s) => ({ symbol: s + "USDT", markPrice: "100", time: quoteTime })) };
    },
  });
  vm.runInContext(script, context);
  await setImmediate();
  return {
    requests, element,
    rows: () => JSON.parse(vm.runInContext("JSON.stringify(currentRows())", context)),
    async refresh() { await vm.runInContext("load()", context); },
    async auto() { timers.get(300_000)(); await setImmediate(); },
    tick(at) { now = ts(at); quoteTime = now; timers.get(1000)(); },
    setSnapshot(value) { publishedData = value; },
    setQuoteTime(value) { quoteTime = value; },
  };
}

test("the October snapshot cannot synthesize December deviations; a paused tab retries static Pages", async () => {
  const archived = snapshot("2026-10-21T13:08:00Z", true);
  archived.rows.push({
    stockSymbol: "AAPL", stockName: "Apple", region: "US", venue: "Gate", exchange: "gate",
    contractSymbol: "AAPL_USDT", currentPrice: 82, closePrice: 80, closeSource: "Nasdaq",
    priceDifference: 2, deviationPct: 2.5, alert: false, timestamp: archived.generatedAt,
  });
  const app = await browser(archived, "2026-12-01T17:02:00Z");
  assert.equal(app.requests.length, 1);
  assert.deepEqual(app.rows(), archived.rows);
  assert.match(app.element("#market-status").innerHTML, /历史快照/);
  assert.match(app.element("#notice strong").textContent, /2026.*10.*21/);
  app.setSnapshot(null);
  await app.auto();
  assert.match(app.element("#notice span").textContent, /快照读取失败/);
  app.setSnapshot(snapshot("2026-12-01T17:01:00Z", true));
  await app.auto();
  assert.deepEqual(app.rows().map((row) => [row.region, row.deviationPct]), [["US", 25], ["KR", 100]]);
});

test("a delayed same-session collection still supplies the correct reference on a weekend", async () => {
  const app = await browser(snapshot("2026-12-04T22:00:00Z"), "2026-12-05T05:30:00Z");
  assert.deepEqual(app.rows().map((row) => row.deviationPct), [25, 100]);
  assert.match(app.element("#notice strong").textContent, /历史快照/);
  app.tick("2026-12-05T05:35:00Z");
  assert.deepEqual(app.rows(), []);
  assert.equal(app.element("#alert-count").textContent, 0);
});

for (const [name, start, end, remaining] of [
  ["New York winter close", "2026-12-01T20:59:00Z", "2026-12-01T21:00:00Z", "KR"],
  ["New York summer close", "2026-07-01T19:59:00Z", "2026-07-01T20:00:00Z", "KR"],
  ["Seoul close", "2026-12-01T06:29:00Z", "2026-12-01T06:30:00Z", "US"],
  ["KRX settlement delay", "2026-12-01T06:32:00Z", "2026-12-01T06:36:00Z", "US"],
]) {
  test(name + " invalidates only the affected regional reference", async () => {
    const app = await browser(snapshot(start), end);
    assert.deepEqual(app.rows().map((row) => row.region), [remaining]);
  });
}

test("the published schedule also protects an early US close while the tab stays open", async () => {
  const source = snapshot("2026-11-27T17:59:00Z", true);
  source.market.nextTransitionAt = ts("2026-11-27T18:00:00Z");
  const app = await browser(source, "2026-11-27T17:59:20Z");
  assert.equal(app.rows().length, 2);
  app.tick("2026-11-27T18:00:00Z");
  assert.deepEqual(app.rows().map((r) => r.region), ["KR"]);
  assert.equal(app.element("#contract-count").textContent, "1 个交易所合约");
});

test("missing, stale and future mark timestamps cannot produce alerts", async () => {
  const app = await browser(snapshot("2026-12-01T16:50:00Z"), "2026-12-01T17:00:00Z");
  for (const bad of [undefined, ts("2026-12-01T16:54:59Z"), ts("2026-12-01T17:05:00Z")]) {
    app.setQuoteTime(bad);
    await app.refresh();
    assert.deepEqual(app.rows(), []);
  }
});

test("Nasdaq half-day cutoff applies even when the exchange schedule is unavailable", async () => {
  const source = snapshot("2026-11-27T15:30:00Z");
  source.usRegularCloseLocal = "2026-11-27T13:00:00";
  const app = await browser(source, "2026-11-27T17:59:30Z");
  assert.equal(app.rows().length, 2);
  app.tick("2026-11-27T18:00:00Z");
  assert.deepEqual(app.rows().map((row) => row.region), ["KR"]);
});

test("browser Binance quotes respect the delayed KRX close and the date on the published daily bar", async () => {
  const regularCloseAt = "2026-11-19T16:30:00+09:00";
  const source = snapshot("2026-11-19T15:29:00+09:00");
  source.krCloseReference = { regularCloseAt, nativeCloses: { SAMSUNG: { date: "2026-11-18", close: 75000 } } };
  const app = await browser(source, "2026-11-19T15:40:00+09:00");
  assert.ok(app.rows().some((row) => row.region === "KR"));
  app.tick(regularCloseAt);
  await app.refresh();
  assert.deepEqual(app.rows().map((row) => row.region), ["US"]);

  source.generatedAt = ts("2026-11-19T16:31:00+09:00");
  app.tick("2026-11-19T16:32:00+09:00");
  app.setSnapshot(source);
  await app.refresh();
  assert.deepEqual(app.rows().map((row) => row.region), ["US"]);
  source.krCloseReference.nativeCloses.SAMSUNG.date = "2026-11-19";
  app.setSnapshot(source);
  await app.refresh();
  assert.ok(app.rows().some((row) => row.region === "KR"));
});

test("a covered market holiday can use the previous trading day's KRX close after 15:30", async () => {
  const source = snapshot("2026-12-25T15:32:00+09:00");
  source.krCloseReference = {
    regularCloseAt: "2026-12-24T15:30:00+09:00", calendarThrough: "2026-12-28T08:00:00+09:00",
    nativeCloses: { SAMSUNG: { date: "2026-12-24", close: 75000 } },
  };
  const app = await browser(source, "2026-12-25T15:33:00+09:00");
  assert.ok(app.rows().some((row) => row.region === "KR"));
});
