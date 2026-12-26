// Made once: building one takes long, and a long list asks thousands of times.
const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, options);
const TIME = format({ hour: "numeric", minute: "2-digit" });
const WEEKDAY = format({ weekday: "short" });
const DAY = format({ month: "short", day: "numeric" });
const DAY_AND_YEAR = format({ month: "short", day: "numeric", year: "numeric" });
const MONTH = format({ month: "long" });

export function formatDateStack(
  timestamp: number,
  now: number = Date.now(),
): { primary: string; secondary: string | null } {
  if (!timestamp) return { primary: "", secondary: null };
  const date = new Date(timestamp);
  const nowDate = new Date(now);

  const sameDay =
    date.getFullYear() === nowDate.getFullYear() &&
    date.getMonth() === nowDate.getMonth() &&
    date.getDate() === nowDate.getDate();

  const time = TIME.format(date);

  if (sameDay) return { primary: time, secondary: null };

  const diffMs = now - timestamp;
  const dayMs = 1000 * 60 * 60 * 24;
  const diffDays = Math.floor(diffMs / dayMs);

  if (diffDays < 7) {
    return { primary: WEEKDAY.format(date), secondary: time };
  }
  if (date.getFullYear() === nowDate.getFullYear()) {
    return { primary: DAY.format(date), secondary: time };
  }
  return { primary: DAY_AND_YEAR.format(date), secondary: time };
}

export function formatRelativeTime(timestamp: number, now: number = Date.now()): string {
  const date = new Date(timestamp);
  const nowDate = new Date(now);
  const sameDay =
    date.getFullYear() === nowDate.getFullYear() &&
    date.getMonth() === nowDate.getMonth() &&
    date.getDate() === nowDate.getDate();

  if (sameDay) return TIME.format(date);

  const diffMs = now - timestamp;
  const dayMs = 1000 * 60 * 60 * 24;
  const diffDays = Math.floor(diffMs / dayMs);

  if (diffDays < 7) return WEEKDAY.format(date);
  if (date.getFullYear() === nowDate.getFullYear()) return DAY.format(date);
  return DAY_AND_YEAR.format(date);
}

/** Section heading a message falls under in a date-sorted list. */
export function dateGroupLabel(timestamp: number, now: number = Date.now()): string {
  if (!timestamp) return "Older";
  const date = new Date(timestamp);
  const nowDate = new Date(now);
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  // Rounded so a 23 or 25 hour day (DST) still counts as one.
  const days = Math.round((midnight(nowDate) - midnight(date)) / 86_400_000);

  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "This week";
  if (date.getFullYear() !== nowDate.getFullYear()) return String(date.getFullYear());
  if (date.getMonth() === nowDate.getMonth()) return "This month";
  return MONTH.format(date);
}

export function initialsFrom(name: string | null | undefined, fallback: string = "?"): string {
  if (!name) return fallback;
  const parts = name
    .replace(/<[^>]+>/g, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return fallback;
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

export function addressName(header: string | null | undefined): string {
  if (!header) return "";
  const match = header.match(/^(.*?)\s*<.*>$/);
  if (match && match[1]) return match[1].replace(/"/g, "").trim();
  return header.trim();
}
