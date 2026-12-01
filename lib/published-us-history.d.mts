export const US_HISTORY_METHOD: string;
export function publishedUsHistory(fetchJson: (url: string) => Promise<unknown>, now?: number): {
  verifiedAt: number;
  load(day: string): Promise<Map<string, number>>;
};
