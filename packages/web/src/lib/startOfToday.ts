/** Midnight of today in the browser's time zone. */

/** Local midnight as ISO (the "today" of KPIs). */
export function startOfToday(now = Date.now()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}
