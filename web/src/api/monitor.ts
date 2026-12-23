import type { MonitorDayDto } from "../types/monitor";

const CLOUD_URL_KEY = "koma_cloud_api_url";

export function loadSavedCloudUrl(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    const paramUrl = params.get("api")?.trim();
    if (paramUrl) return paramUrl.replace(/\/+$/, "");
    const stored = window.localStorage.getItem(CLOUD_URL_KEY)?.trim();
    if (stored) return stored.replace(/\/+$/, "");
  } catch {
    // Storage is optional. The page can still use an explicitly entered address.
  }
  const envUrl = import.meta.env.VITE_CLOUD_API_URL;
  return (envUrl ?? "").trim().replace(/\/+$/, "");
}

export function saveCloudUrl(url: string): void {
  try {
    const clean = url.trim().replace(/\/+$/, "");
    if (clean) window.localStorage.setItem(CLOUD_URL_KEY, clean);
    else window.localStorage.removeItem(CLOUD_URL_KEY);
  } catch {
    // Storage is optional.
  }
}

export async function readJournal(
  base: string, date: string | null, request: (url: string) => Promise<Response>,
): Promise<MonitorDayDto> {
  const query = date ? `?date=${encodeURIComponent(date)}` : "";
  const response = await request(`${base}/journal${query}`);
  async function json<T>(res: Response): Promise<T> {
    if (res.status === 401) throw new Error("私密查看凭证无效");
    if (!res.ok) throw new Error(`监测服务暂时无法读取（${res.status}）`);
    return res.json();
  }
  if (response.status !== 404 && response.status !== 405) return json(response);

  // Pin the second read to the date chosen by an older Collector, even across midnight.
  const day = await json<Omit<MonitorDayDto, "stats"> & { hourly_activities?: unknown }>(
    await request(`${base}/day${query}`),
  );
  const { stats, date: overviewDate } = await json<Pick<MonitorDayDto, "stats" | "date">>(
    await request(`${base}/overview?date=${encodeURIComponent(day.date)}`),
  );
  if (overviewDate !== day.date || (date && date !== day.date)) throw new Error("监测服务返回的日期不一致");
  delete day.hourly_activities;
  return Object.assign(day, { stats });
}

export async function fetchJournal(baseUrl: string, date: string | null, token: string, signal: AbortSignal) {
  const origin = new URL(baseUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && loopback)) {
    throw new Error("监测服务需要 HTTPS");
  }

  return readJournal(`${baseUrl}/api/${token ? "private" : "public"}`, date, url => fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal, credentials: "omit", redirect: "error",
  }));
}
