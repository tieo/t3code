const DAY = 24 * 60 * 60 * 1000;

function startOfDay(at: number): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * The time a card shows, as the mock does and in his locale: the time of day on a 24 hour clock
 * for today, the weekday and time within the last week, otherwise the date and time.
 */
export function zenCardTime(at: string, now: number, locale: string | undefined): string {
  const date = new Date(at);
  const time = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  const days = Math.round((startOfDay(now) - startOfDay(date.getTime())) / DAY);
  if (days <= 0) return date.toLocaleTimeString(locale, time);
  if (days < 7) return date.toLocaleString(locale, { weekday: "short", ...time }).replace(",", "");
  return date.toLocaleString(locale, { day: "numeric", month: "short", ...time });
}
