type UsCatalogItem = { region: string; name: string };

export function lastCompletedUsSession(info: unknown, now?: number): string | null;

export function fetchUsCloses(options: {
  catalog: Map<string, UsCatalogItem> | Record<string, UsCatalogItem>;
  fetchJson: (url: string, init?: RequestInit) => Promise<unknown>;
  loadPublishedCloses?: (day: string) => Promise<Map<string, number>>;
  now?: number;
}): Promise<{
  closes: Map<string, number>;
  sources: Map<string, string>;
  asOf: string | null;
  sessionDay: string | null;
  usRegularCloseLocal: string | null;
  errors: string[];
}>;
