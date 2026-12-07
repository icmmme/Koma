export const DEFAULT_TIMEZONE = "Asia/Shanghai";

export function parseDateDay(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const millis = Date.UTC(year, month - 1, day);
  const dt = new Date(millis);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(millis / 86_400_000);
}

export function isValidDateIso(value: string): boolean {
  return parseDateDay(value) !== null;
}

export function formatLocalDate(date: Date, tz: string = DEFAULT_TIMEZONE): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz || DEFAULT_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function formatLocalHour(date: Date, tz: string = DEFAULT_TIMEZONE): number {
  const hourStr = new Intl.DateTimeFormat("en-US", {
    timeZone: tz || DEFAULT_TIMEZONE,
    hour: "2-digit",
    hour12: false,
  }).format(date);
  const parsed = Number.parseInt(hourStr, 10);
  if (!Number.isFinite(parsed)) return 0;
  return parsed === 24 ? 0 : Math.max(0, Math.min(23, parsed));
}

export function resolveDateIso(input: string | null | undefined, tz: string): string {
  if (input && isValidDateIso(input)) {
    return input;
  }
  return formatLocalDate(new Date(), tz);
}
