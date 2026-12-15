import { config } from "../config/index.js";

/**
 * Timezone-aware date helpers. All persisted timestamps are epoch ms (timezone-safe);
 * the only timezone-sensitive surfaces are human-readable dates: the "today" in agent
 * prompts and legacy monthly partition labels. Both go through here (default TZ from config).
 * Implemented with Intl — no external dependency.
 */
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatterCache.get(timeZone);
  if (!f) {
    const options: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
    try {
      f = new Intl.DateTimeFormat("en-CA", { timeZone, ...options }); // en-CA → YYYY-MM-DD
    } catch {
      // invalid IANA name: fall back to UTC once, warn at runtime via caller
      f = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", ...options });
    }
    formatterCache.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Local calendar date "YYYY-MM-DD" for the given instant in the given timezone. */
export function formatDateIn(date: Date, timeZone: string = config.timezone.name): string {
  return formatterFor(timeZone).format(date);
}

/** Today's local date (configured timezone) — safe to call per request (formatter cached). */
export function today(timeZone: string = config.timezone.name): string {
  return formatDateIn(new Date(), timeZone);
}

/**
 * Calendar arithmetic on a "YYYY-MM-DD" local day label (inclusive ranges,
 * e.g. usage-history windows). Day labels are timezone-free calendar values, so
 * UTC midnight arithmetic is exact — no DST/offset drift.
 */
export function addDays(day: string, delta: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error(`invalid day label: ${day}`);
  const base = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(base + delta * 86_400_000).toISOString().slice(0, 10);
}

/** Legacy monthly partition label `_YYYY_MM` in the configured timezone (kept for compatibility). */
export function partitionNameForMonth(date: Date, timeZone: string = config.timezone.name): string {
  const ymd = formatDateIn(date, timeZone);
  const [y, m] = ymd.split("-");
  return `_${y}_${m}`;
}
