const DATA_URL = "https://surfacebuaa-maker.github.io/perpscope-stock-monitor/data.json";
export const US_HISTORY_METHOD = "nasdaq-daily-bar-close-v1";
const RECHECK_MS = 4 * 60 * 60_000;

// A new collector process can reuse the preceding publication. Carry the oldest
// verification time forward so frequent republishes still pick up vendor corrections.
export function publishedUsHistory(fetchJson, now = Date.now()) {
  const history = {
    verifiedAt: now,
    async load(day) {
      const snapshot = await fetchJson(DATA_URL);
      const proof = snapshot?.usCloseHistory;
      if (proof?.method !== US_HISTORY_METHOD || proof.sessionDay !== day
          || !Number.isFinite(proof.verifiedAt) || proof.verifiedAt > now
          || now - proof.verifiedAt >= RECHECK_MS) return new Map();
      const prices = new Map(Object.entries(snapshot.unifiedCloses ?? {}).filter(([symbol, value]) =>
        snapshot.stockCatalog?.[symbol]?.region === "US" && Number.isFinite(value) && value > 0));
      if (prices.size) history.verifiedAt = proof.verifiedAt;
      return prices;
    },
  };
  return history;
}
