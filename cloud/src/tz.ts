export const DEFAULT_TIMEZONE = "Asia/Shanghai";

function zonedFormatter(locale: string, options: Intl.DateTimeFormatOptions) {
  const formatters = new Map<string, Intl.DateTimeFormat>();
  return (tz: string) => {
    const timeZone = tz || DEFAULT_TIMEZONE;
    let formatter = formatters.get(timeZone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone });
      formatters.set(timeZone, formatter);
    }
    return formatter;
  };
}

const dateFormatter = zonedFormatter("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const hourFormatter = zonedFormatter("en-US", { hour: "2-digit", hour12: false });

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
  return dateFormatter(tz).format(date);
}

export function formatLocalHour(date: Date, tz: string = DEFAULT_TIMEZONE): number {
  const hourStr = hourFormatter(tz).format(date);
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
