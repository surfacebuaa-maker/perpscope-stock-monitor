const state = {
  snapshot: null,
  browserRows: [],
  binanceError: "",
  loadError: "",
  displayKey: "",
  query: "",
  region: "ALL",
  sort: "abs_pct",
  alertsOnly: false,
  expanded: new Set(),
  loading: false,
};

const aliases = {
  AMDSTOCK: "AMD", APPSTOCK: "APP", CATSTOCK: "CAT", DIASTOCK: "DIA",
  GMESTOCK: "GME", NOKIA: "NOK", NOKSTOCK: "NOK", PENGSTOCK: "PENG",
  QNT: "QNTX", SKHX: "SKHYNIX", SMSN: "SAMSUNG", STXSTOCK: "STX",
  VRTXSTOCK: "VRTX", WENSTOCK: "WEN",
};

const price = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]);

function signed(value, suffix = "") {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}${suffix}`;
}

function direction(value) {
  if (value === null || value === undefined) return "neutral";
  return value >= 0 ? "positive" : "negative";
}

function canonical(raw) {
  let value = String(raw ?? "").toUpperCase().replaceAll("-", "").replaceAll("_", "").trim();
  if (aliases[value]) value = aliases[value];
  if (value.endsWith("STOCK")) value = value.slice(0, -5);
  return aliases[value] ?? value;
}

// A delayed collection can still supply the same completed close. Limit its
// use with a new mark to one day and stop at each region's next regular close.
const DAY = 86_400_000;
const REFRESH = 300_000;
const marketClocks = Object.fromEntries(Object.entries({ US: "America/New_York", KR: "Asia/Seoul" })
  .map(([region, timeZone]) => [region, new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23",
  })]));
const newYorkTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function lastCloseDay(at, region, settlement = false) {
  const parts = Object.fromEntries(marketClocks[region].formatToParts(at).map(({ type, value }) => [type, value]));
  let day = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  // Older snapshots only recorded an estimated KRX settlement time.
  const cutoff = region === "KR" ? (settlement ? 15 * 60 + 35 : 15 * 60 + 30) : 16 * 60;
  if (Number(parts.hour) * 60 + Number(parts.minute) < cutoff) day -= DAY;
  while ([0, 6].includes(new Date(day).getUTCDay())) day -= DAY;
  return day;
}

function koreanReferenceCurrent(snapshot, now) {
  const reference = snapshot.krCloseReference;
  const cutoff = Date.parse(reference?.regularCloseAt);
  if (!Number.isFinite(cutoff)) {
    return lastCloseDay(snapshot.generatedAt, "KR", true) === lastCloseDay(now, "KR");
  }
  if (now < cutoff) return true;
  if (snapshot.generatedAt < cutoff) return false;
  const publishedDay = Date.parse(reference.regularCloseAt.slice(0, 10));
  const requiredDay = now < Date.parse(reference.calendarThrough) ? publishedDay : Math.max(publishedDay, lastCloseDay(now, "KR"));
  const closes = Object.values(reference.nativeCloses);
  return closes.length > 0 && closes.every(({ date }) => Date.parse(date) === requiredDay);
}

function snapshotWindow(snapshot, now = Date.now()) {
  const start = snapshot?.generatedAt;
  const age = now - start;
  if (!Number.isFinite(start) || age < 0 || age >= DAY) return { US: false, KR: false, historical: true };
  const scheduledClose = snapshot.market?.open && snapshot.market.nextTransitionAt;
  const nasdaqCutoff = snapshot.usRegularCloseLocal;
  const crossedNasdaqClose = nasdaqCutoff && newYorkTime.format(now).replace(" ", "T") >= nasdaqCutoff;
  const US = !crossedNasdaqClose && !(scheduledClose > start && scheduledClose <= now)
    && lastCloseDay(start, "US") === lastCloseDay(now, "US");
  const KR = koreanReferenceCurrent(snapshot, now);
  return { US, KR, historical: age >= 3 * REFRESH || !US || !KR };
}

function visibleBrowserRows(availability, now) {
  return state.browserRows.filter((row) => availability[row.region] && row.timestamp > now - REFRESH);
}

function currentRows(now = Date.now()) {
  return [...(state.snapshot?.rows ?? []), ...visibleBrowserRows(snapshotWindow(state.snapshot, now), now)];
}

function displayKey(availability, browserCount) {
  return [availability.US, availability.KR, availability.historical, browserCount].join("/");
}

async function binanceInstruments() {
  const cacheKey = "perpscope-binance-instruments-v1";
  try {
    const cached = JSON.parse(localStorage.getItem(cacheKey) ?? "null");
    if (cached?.expiresAt > Date.now() && Array.isArray(cached.items)) return cached.items;
  } catch { /* ignore a damaged local cache */ }
  const response = await fetch("https://fapi.binance.com/fapi/v1/exchangeInfo", { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  const items = (payload.symbols ?? []).filter((item) => item.contractType === "TRADIFI_PERPETUAL" && item.status === "TRADING" && ["EQUITY", "KR_EQUITY"].includes(item.underlyingType));
  try { localStorage.setItem(cacheKey, JSON.stringify({ expiresAt: Date.now() + 3_600_000, items })); } catch { /* storage is optional */ }
  return items;
}

async function loadBrowserBinance(snapshot) {
  const initial = snapshotWindow(snapshot);
  if ((!initial.US && !initial.KR) || (snapshot.rows ?? []).some((row) => row.exchange === "binance")) return;
  try {
    const [instruments, pricesResponse] = await Promise.all([
      binanceInstruments(),
      fetch("https://fapi.binance.com/fapi/v1/premiumIndex", { signal: AbortSignal.timeout(10_000) }),
    ]);
    if (!pricesResponse.ok) throw new Error(`HTTP ${pricesResponse.status}`);
    const priceRows = await pricesResponse.json();
    const prices = new Map(priceRows.map((row) => [row.symbol, { price: Number(row.markPrice), time: Number(row.time) }]));
    const now = Date.now();
    const availability = snapshotWindow(snapshot, now);
    state.browserRows = instruments.flatMap((item) => {
      const stockSymbol = canonical(item.baseAsset);
      const catalogItem = snapshot.stockCatalog?.[stockSymbol];
      const quote = prices.get(item.symbol);
      const region = item.underlyingType === "KR_EQUITY" ? "KR" : catalogItem?.region;
      if (!availability[region] || !catalogItem || !(quote?.price > 0) || !Number.isFinite(quote.price)
        || !Number.isFinite(quote.time) || quote.time < snapshot.generatedAt
        || quote.time <= now - REFRESH || quote.time > now) return [];
      const reference = snapshot.unifiedCloses?.[stockSymbol];
      const closePrice = Number.isFinite(reference) && reference > 0 ? reference : null;
      const priceDifference = closePrice === null ? null : quote.price - closePrice;
      const deviationPct = closePrice === null ? null : (priceDifference / closePrice) * 100;
      return [{
        id: `binance:${item.symbol}`,
        stockSymbol,
        stockName: catalogItem.name,
        region,
        exchange: "binance",
        venue: "Binance",
        contractSymbol: item.symbol,
        currentPrice: quote.price,
        closePrice,
        closeSource: closePrice === null ? null : (catalogItem.region === "KR" ? "KRX · USD/KRW" : "Nasdaq"),
        priceDifference,
        deviationPct,
        alert: deviationPct !== null && Math.abs(deviationPct) >= 20,
        timestamp: quote.time,
      }];
    });
  } catch (error) {
    state.binanceError = `Binance 浏览器直连: ${error instanceof Error ? error.message : "读取失败"}`;
  }
}

function groupsFromRows(rows = currentRows()) {
  const grouped = new Map();
  for (const row of rows) grouped.set(row.stockSymbol, [...(grouped.get(row.stockSymbol) ?? []), row]);
  const normalized = state.query.trim().toLowerCase();
  return [...grouped.entries()]
    .map(([symbol, contracts]) => {
      const sorted = [...contracts].sort((a, b) => Math.abs(b.deviationPct ?? 0) - Math.abs(a.deviationPct ?? 0));
      const priced = sorted.filter((row) => row.deviationPct !== null);
      return {
        symbol,
        stockName: contracts[0].stockName,
        region: contracts[0].region,
        closePrice: contracts.find((row) => row.closePrice !== null)?.closePrice ?? null,
        closeSource: contracts.find((row) => row.closeSource)?.closeSource ?? null,
        contracts: sorted,
        maxAbs: priced[0] ?? sorted[0],
        maxPositive: priced.length ? Math.max(...priced.map((row) => row.deviationPct)) : null,
        minNegative: priced.length ? Math.min(...priced.map((row) => row.deviationPct)) : null,
        maxPoints: priced.length ? Math.max(...priced.map((row) => Math.abs(row.priceDifference ?? 0))) : 0,
        alert: contracts.some((row) => row.alert),
      };
    })
    .filter((group) => state.region === "ALL" || group.region === state.region)
    .filter((group) => !state.alertsOnly || group.alert)
    .filter((group) => !normalized || `${group.symbol} ${group.stockName} ${group.contracts.map((row) => `${row.contractSymbol} ${row.venue}`).join(" ")}`.toLowerCase().includes(normalized))
    .sort((a, b) => {
      if (state.sort === "symbol") return a.symbol.localeCompare(b.symbol);
      if (state.sort === "contracts") return b.contracts.length - a.contracts.length || a.symbol.localeCompare(b.symbol);
      if (state.sort === "pct_desc") return (b.maxPositive ?? -Infinity) - (a.maxPositive ?? -Infinity);
      if (state.sort === "pct_asc") return (a.minNegative ?? Infinity) - (b.minNegative ?? Infinity);
      if (state.sort === "points") return b.maxPoints - a.maxPoints;
      return Math.abs(b.maxAbs?.deviationPct ?? 0) - Math.abs(a.maxAbs?.deviationPct ?? 0);
    });
}

function contractLine(row) {
  const tone = direction(row.deviationPct);
  return `<div class="contract-line ${row.alert ? "alert" : ""}">
    <span class="contract-cell"><strong>${escapeHtml(row.venue)}</strong><small>${escapeHtml(row.contractSymbol)}${Number.isFinite(row.timestamp) ? ` · ${clock.format(row.timestamp)}` : ""}</small></span>
    <strong class="numeric current-price">${price.format(row.currentPrice)}</strong>
    <strong class="numeric difference ${tone}">${signed(row.priceDifference)}</strong>
    <span class="deviation ${tone}">${row.alert ? "<b>警报</b>" : ""}<strong>${signed(row.deviationPct, "%")}</strong></span>
  </div>`;
}

function groupCard(group, index) {
  const open = state.expanded.has(group.symbol);
  const tone = direction(group.maxAbs?.deviationPct ?? null);
  return `<article class="stock-card ${group.alert ? "alert" : ""} ${open ? "expanded" : ""}">
    <button class="stock-summary" data-symbol="${escapeHtml(group.symbol)}" aria-expanded="${open}">
      <span class="asset-cell"><span class="rank">${String(index + 1).padStart(2, "0")}</span><span class="region-tag ${group.region.toLowerCase()}">${group.region}</span><span class="asset-title"><strong>${escapeHtml(group.symbol)}</strong><small>${escapeHtml(group.stockName)}</small></span></span>
      <span class="close-cell"><strong>${group.closePrice === null ? "—" : price.format(group.closePrice)}</strong><small>${group.closeSource ? `${escapeHtml(group.closeSource)} 常规收盘价` : "统一源暂无数据"}</small></span>
      <span class="contract-cell"><strong>${escapeHtml(group.maxAbs?.venue ?? "—")}</strong><small>${escapeHtml(group.maxAbs?.contractSymbol ?? "暂无合约")}</small></span>
      <span class="deviation ${tone}">${group.alert ? "<b>警报</b>" : ""}<strong>${signed(group.maxAbs?.deviationPct ?? null, "%")}</strong></span>
      <span class="contract-count"><strong>${group.contracts.length}</strong><small>个合约</small><i aria-hidden="true">⌄</i></span>
    </button>
    ${open ? `<div class="contract-list"><div class="contract-list-head"><span>交易所 / 合约名</span><span>合约现价</span><span>价差</span><span>偏离百分比</span></div>${group.contracts.map(contractLine).join("")}</div>` : ""}
  </article>`;
}

function render() {
  if (!state.snapshot) return;
  const now = Date.now();
  const availability = snapshotWindow(state.snapshot, now);
  const browserRows = visibleBrowserRows(availability, now);
  state.displayKey = displayKey(availability, browserRows.length);
  const allRows = [...(state.snapshot.rows ?? []), ...browserRows];
  const groups = groupsFromRows(allRows);
  const stockCount = new Set(allRows.map((row) => row.stockSymbol)).size;
  const alertStocks = new Set(allRows.filter((row) => row.alert).map((row) => row.stockSymbol)).size;
  const largest = [...allRows].filter((row) => row.deviationPct !== null).sort((a, b) => Math.abs(b.deviationPct) - Math.abs(a.deviationPct))[0];

  $("#stock-count").textContent = stockCount;
  $("#contract-count").textContent = `${allRows.length} 个交易所合约`;
  $("#alert-count").textContent = alertStocks;
  $("#alert-detail").textContent = `${allRows.filter((row) => row.alert).length} 个合约触发`;
  $("#coverage").textContent = `${allRows.filter((row) => row.closePrice != null).length}/${allRows.length}`;
  $("#venue-count").textContent = `${state.snapshot.closeProvider ?? "Nasdaq / KRX"} · ${new Set(allRows.map((row) => row.exchange)).size} 个市场`;
  $("#venue-count").title = state.snapshot.closeAsOf ?? "";
  const captured = Number.isFinite(state.snapshot.generatedAt) ? clock.format(state.snapshot.generatedAt) : "时间未知";
  $("#updated-at").textContent = `快照 · ${captured} 北京时间`;

  const market = $("#market-status");
  market.classList.toggle("open", !availability.historical && Boolean(state.snapshot.market?.open));
  market.innerHTML = `<span></span> ${availability.historical ? "历史快照" : escapeHtml(state.snapshot.market?.label ?? "美股时段未知")}`;

  const hero = $("#hero-stat");
  hero.classList.toggle("negative", Boolean(largest && largest.deviationPct < 0));
  hero.innerHTML = `<span>${availability.historical ? "所示行情最大收盘偏离" : "当前最大收盘偏离"}</span><strong>${largest ? signed(largest.deviationPct, "%") : "—"}</strong><small>${largest ? `${escapeHtml(largest.stockSymbol)} · ${escapeHtml(largest.venue)} · ${escapeHtml(largest.contractSymbol)}` : "等待行情数据"}</small>`;

  const notice = $("#notice");
  const errors = (state.snapshot.errors ?? []).filter((error) => !browserRows.length || !String(error).startsWith("Binance"));
  if (state.binanceError) errors.push(state.binanceError);
  if (state.loadError) errors.unshift(state.loadError);
  if (availability.historical) {
    notice.classList.remove("hidden");
    notice.querySelector("strong").textContent = `历史快照 · ${captured} 北京时间`;
    notice.querySelector("span").textContent = [
      browserRows.length ? "币安补充报价仅采用仍适用的收盘基准，展开合约可查看报价时间。" : "所示报价、偏离及警报均为快照记录，等待新数据。",
      state.loadError,
    ].filter(Boolean).join(" ");
  } else if (errors.length) {
    notice.classList.remove("hidden");
    notice.querySelector("strong").textContent = allRows.length ? "部分市场受限，已保留可用报价" : "行情源暂时不可用";
    notice.querySelector("span").textContent = errors.slice(0, 3).join("；");
  } else notice.classList.add("hidden");

  $("#rows").innerHTML = groups.length
    ? groups.map(groupCard).join("")
    : `<div class="empty-state"><strong>${allRows.length ? "没有符合条件的合约" : "正在等待首次行情采集"}</strong><span>${allRows.length ? "试试关闭 20% 筛选或清空搜索词。" : "GitHub Actions 完成后会自动显示。"}</span></div>`;
  $("#expand-all").textContent = groups.length && groups.every((group) => state.expanded.has(group.symbol)) ? "全部收起" : "全部展开";
}

async function load(automatic = false) {
  if (state.loading) return;
  state.loading = true;
  $("#refresh").disabled = true;
  try {
    const response = await fetch(`./data.json?t=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const snapshot = await response.json();
    if (!Array.isArray(snapshot?.rows)) throw new Error("快照缺少合约数据");
    const unchanged = state.snapshot?.generatedAt === snapshot.generatedAt;
    if (!unchanged) state.browserRows = [];
    state.snapshot = snapshot;
    state.loadError = "";
    state.binanceError = "";
    render();
    if (!(automatic === true && unchanged && snapshot.market?.open)) await loadBrowserBinance(snapshot);
    render();
  } catch (error) {
    state.loadError = `快照读取失败：${error instanceof Error ? error.message : "请稍后重试"}`;
    if (state.snapshot) render();
    else {
      const notice = $("#notice");
      notice.classList.remove("hidden");
      notice.querySelector("strong").textContent = "行情数据暂时不可用";
      notice.querySelector("span").textContent = state.loadError;
    }
  } finally {
    state.loading = false;
    $("#refresh").disabled = false;
  }
}

$("#search").addEventListener("input", (event) => { state.query = event.target.value; render(); });
$("#sort").addEventListener("change", (event) => { state.sort = event.target.value; render(); });
$("#alerts-only").addEventListener("click", (event) => { state.alertsOnly = !state.alertsOnly; event.currentTarget.classList.toggle("active", state.alertsOnly); render(); });
document.querySelectorAll("[data-region]").forEach((button) => button.addEventListener("click", () => {
  state.region = button.dataset.region;
  document.querySelectorAll("[data-region]").forEach((candidate) => candidate.classList.toggle("active", candidate === button));
  render();
}));
$("#rows").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-symbol]");
  if (!button) return;
  const symbol = button.dataset.symbol;
  if (state.expanded.has(symbol)) state.expanded.delete(symbol); else state.expanded.add(symbol);
  render();
});
$("#expand-all").addEventListener("click", () => {
  const groups = groupsFromRows();
  const allOpen = groups.length && groups.every((group) => state.expanded.has(group.symbol));
  groups.forEach((group) => allOpen ? state.expanded.delete(group.symbol) : state.expanded.add(group.symbol));
  render();
});
$("#refresh").addEventListener("click", load);

setInterval(() => {
  if (!state.snapshot) return;
  const now = Date.now();
  const availability = snapshotWindow(state.snapshot, now);
  if (displayKey(availability, visibleBrowserRows(availability, now).length) !== state.displayKey) render();
  const age = Math.floor((now - state.snapshot.generatedAt) / 1000);
  const remaining = Math.max(0, 300 - age);
  $("#refresh-timer").textContent = remaining ? `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}` : "待更新";
}, 1000);
setInterval(() => { void load(true); }, REFRESH);
void load();
