/** A cron expression in words. */

export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/**
 * A cron expression with weekday names in its 5th field as numbers (`0 9 * * mon` → `0 9 * * 1`, `mon-fri` → `1-5`,
 * VM-2078), lower-cased; anything else as it is. Cron takes the names in any case.
 */
export function cronWeekdayNumbers(expr: string): string {
  const f = expr.trim().toLowerCase().split(/\s+/);
  if (f.length !== 5) return expr.trim().toLowerCase();
  f[4] = f[4]!.replace(/[a-z]{3}/g, (name) => {
    const n = DAY_NAMES.indexOf(name);
    return n < 0 ? name : String(n);
  });
  return f.join(' ');
}

/** A human line for common 5-field cron expressions; null when it is something else. */
export function describeCron(expr: string): string | null {
  const f = cronWeekdayNumbers(expr).split(/\s+/);
  if (f.length !== 5) return null;
  const [m, h, dom, mon, dow] = f as [string, string, string, string, string];
  const every = /^\*\/(\d+)$/;
  if (every.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*')
    return `every ${every.exec(m)![1]} minutes`;
  if (!/^\d+$/.test(m)) return null;
  if (h === '*' && dom === '*' && mon === '*' && dow === '*') return `every hour at minute ${m}`;
  if (!/^\d+$/.test(h) || mon !== '*') return null;
  const at = `${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
  if (dom === '*' && dow === '*') return `every day at ${at}`;
  if (dom === '*' && dow === '1-5') return `weekdays at ${at}`;
  if (dom === '*' && /^[0-6]$/.test(dow)) return `every ${DAYS[Number(dow)]} at ${at}`;
  if (/^\d+$/.test(dom) && dow === '*') return `on day ${dom} of every month at ${at}`;
  return null;
}
