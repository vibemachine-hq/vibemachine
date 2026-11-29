/**
 * Codex account limits (task 540): `codex exec --json` prints no rate limits, but the CLI writes them into the
 * session's rollout file under `CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl` (`token_count` events
 * with `rate_limits.primary|secondary {used_percent, window_minutes, resets_at}`). After a Codex process ends the node
 * reads the newest report of that thread and sends it as a `rate_windows` event, so the master stores the account-wide
 * windows like Claude's.
 */
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentEvent } from '@vibem/shared';

type RateWindows = Extract<AgentEvent, { kind: 'rate_windows' }>;

/** Most bytes read from the end of a rollout (the newest `token_count` is near the end). */
const TAIL_BYTES = 256 * 1024;

/** The rollout file of `threadId` under `codexHome/sessions` (newest day first), or null. */
export async function findRollout(codexHome: string, threadId: string): Promise<string | null> {
  const root = join(codexHome, 'sessions');
  const desc = async (dir: string) =>
    (await readdir(dir).catch(() => [] as string[]))
      .filter((n) => !n.startsWith('.'))
      .sort()
      .reverse();
  for (const y of await desc(root)) {
    for (const m of await desc(join(root, y))) {
      for (const d of await desc(join(root, y, m))) {
        const dir = join(root, y, m, d);
        const hit = (await desc(dir)).find((f) => f.startsWith('rollout-') && f.endsWith(`${threadId}.jsonl`));
        if (hit) return join(dir, hit);
      }
    }
  }
  return null;
}

/** The newest `rate_limits` object in rollout text (any nesting), else null. */
export function lastRateLimits(text: string): Record<string, unknown> | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"rate_limits"')) continue;
    try {
      const found = findKey(JSON.parse(line), 'rate_limits');
      if (found && typeof found === 'object') return found as Record<string, unknown>;
    } catch {
      // a cut first line of the tail, or a partial last line
    }
  }
  return null;
}

function findKey(v: unknown, key: string): unknown {
  if (!v || typeof v !== 'object') return undefined;
  if (key in v && (v as Record<string, unknown>)[key]) return (v as Record<string, unknown>)[key];
  for (const child of Object.values(v)) {
    const hit = findKey(child, key);
    if (hit) return hit;
  }
  return undefined;
}

/** `rate_limits` → a `rate_windows` event (`primary`/`secondary`, used percent → 0–1); null without windows. */
export function rateWindowsOf(limits: Record<string, unknown>): RateWindows | null {
  const windows: RateWindows['windows'] = [];
  for (const name of ['primary', 'secondary']) {
    const w = limits[name] as Record<string, unknown> | null | undefined;
    if (!w || typeof w.used_percent !== 'number' || !Number.isFinite(w.used_percent)) continue;
    windows.push({
      name,
      utilization: Math.max(0, w.used_percent / 100),
      ...(typeof w.resets_at === 'number' ? { resetsAt: new Date(w.resets_at * 1000).toISOString() } : {}),
      ...(typeof w.window_minutes === 'number' ? { windowMinutes: Math.round(w.window_minutes) } : {}),
    });
  }
  return windows.length ? { kind: 'rate_windows', windows } : null;
}

/** The thread's newest windows from its rollout, or null (no file, no report). Never throws. */
export async function codexRateWindows(codexHome: string, threadId: string): Promise<RateWindows | null> {
  try {
    const file = await findRollout(codexHome, threadId);
    if (!file) return null;
    const size = (await stat(file)).size;
    const fh = await open(file, 'r');
    try {
      const len = Math.min(size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      const limits = lastRateLimits(buf.toString('utf8'));
      return limits ? rateWindowsOf(limits) : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}
