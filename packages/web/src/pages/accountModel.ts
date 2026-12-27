/** What other pages show about accounts, apart from the accounts panel itself (VM-3085). */
import { clock } from '../ui/format.js';

export const ACCOUNTS_KEYS = {
  list: ['accounts', 'list'] as const,
  /** The global config document (overrides + effective), for the on-limit policy. */
  config: ['config', 'global-doc'] as const,
};

export function capacityLabel(usd: number): string {
  if (usd >= 1000) return `$${(usd / 1000).toFixed(1)}k`;
  return usd >= 10 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
}

/** `14:05` today, else `Mon 14:05`. */
export function resetLabel(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const time = clock(iso);
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`;
}
