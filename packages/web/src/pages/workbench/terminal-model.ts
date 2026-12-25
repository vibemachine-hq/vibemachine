/**
 * Pure helpers of the Terminal pane (task 483): tab labels, the phone's extra keys, Ctrl combination, reconnect
 * backoff and the attach socket URL/frames (API.md "Terminals").
 */
import type { Terminal } from '@vibem/shared';

/** Label of a terminal tab: what it runs in, plus `read-only` for a run that is not taken over. */
export function tabLabel(
  t: Pick<Terminal, 'kind' | 'run_id' | 'container' | 'node_name' | 'writable'> & Partial<Pick<Terminal, 'id'>>,
): string {
  // Several workspace terminals tell apart by their short id (= the end of their `vibem/term-<id>` branch, task 499).
  if (t.kind === 'workspace') return `workspace${t.id ? ` ${t.id.slice(-8).toLowerCase()}` : ''} · ${t.node_name}`;
  if (t.kind === 'node') return `node · ${t.node_name}`;
  if (t.kind === 'run' && t.run_id) {
    return `run ${t.run_id.slice(-8).toLowerCase()} · ${t.node_name}${t.writable ? '' : ' · read-only'}`;
  }
  return `${shortContainer(t.container)} · ${t.node_name}`;
}

/** The phone's tab label (task 499): what tells terminals apart, without the node. */
export function shortTabLabel(
  t: Pick<Terminal, 'kind' | 'run_id' | 'container'> & Partial<Pick<Terminal, 'id'>>,
): string {
  if (t.kind === 'workspace') return t.id ? `ws ${t.id.slice(-8).toLowerCase()}` : 'workspace';
  if (t.kind === 'node') return 'node';
  if (t.kind === 'run' && t.run_id) return `run ${t.run_id.slice(-8).toLowerCase()}`;
  return shortContainer(t.container);
}

/** `vibem-env-shop-db` → `env-shop-db`; run containers → `run-<last 8>` (the short run id, task 492). */
export function shortContainer(name: string): string {
  const run = /^vibem-run-([0-9a-z]{26})$/.exec(name);
  if (run) return `run-${run[1]!.slice(-8)}`;
  return name.replace(/^vibem-/, '');
}

/** The phone's extra key row (DESIGN `ExtraKeyRow`): label → bytes sent (Ctrl is a toggle, Paste reads the clipboard). */
export const EXTRA_KEYS: readonly { label: string; aria?: string; send?: string; kind?: 'ctrl' | 'paste' }[][] = [
  [
    { label: 'Esc', send: '\x1b' },
    { label: 'Tab', send: '\t' },
    { label: 'Ctrl', kind: 'ctrl' },
    { label: 'Alt', send: '\x1b' },
    { label: '|', send: '|' },
    { label: '~', send: '~' },
    { label: '/', send: '/' },
  ],
  [
    { label: '←', aria: 'Left', send: '\x1b[D' },
    { label: '↓', aria: 'Down', send: '\x1b[B' },
    { label: '↑', aria: 'Up', send: '\x1b[A' },
    { label: '→', aria: 'Right', send: '\x1b[C' },
    { label: 'PgUp', send: '\x1b[5~' },
    { label: 'PgDn', send: '\x1b[6~' },
    { label: 'Paste', kind: 'paste' },
  ],
];

/**
 * Applies a held Ctrl to typed input: a letter (or one of `@[\]^_ ?`) becomes its control code (`c` → `\x03`);
 * anything else passes unchanged. Returns null when Ctrl does not apply (the toggle stays held).
 */
export function withCtrl(data: string): string | null {
  if (data.length !== 1) return null;
  const c = data.toUpperCase().charCodeAt(0);
  if (c === 0x3f) return '\x7f'; // Ctrl+?
  if (c === 0x20) return '\x00'; // Ctrl+Space
  if (c >= 0x40 && c <= 0x5f) return String.fromCharCode(c & 0x1f);
  return null;
}

/** Delay before reconnect attempt `n` (1-based): 0.5 s, 1 s, 2 s … capped at 10 s. */
export function reconnectDelay(n: number): number {
  return Math.min(10_000, 500 * 2 ** Math.max(0, n - 1));
}

/** WebSocket URL of a terminal's attach path on the current origin. */
export function attachUrl(path: string, loc: Pick<Location, 'protocol' | 'host'> = window.location): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}${path}`;
}

export const inputFrame = (d: string) => JSON.stringify({ t: 'i', d });
export const resizeFrame = (cols: number, rows: number) =>
  JSON.stringify({ t: 'r', cols: clamp(cols, 10, 500), rows: clamp(rows, 4, 200) });

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v)));

/** Close codes that mean "do not reconnect": the terminal ended (1000) or does not exist (4404). */
export function finalClose(code: number): boolean {
  return code === 1000 || code === 4404;
}

/**
 * The chosen entry of the target list (VM-2668). A run that ended, or a container or node that is gone, has none any
 * more: the first entry takes its place and `gone` is what the form says about it.
 */
export function chosenTarget<T extends { value: string; label: string }>(
  options: readonly T[],
  choice: { value: string; label: string } | null,
): { selected: T | null; gone: string | null } {
  const first = options[0] ?? null;
  if (!choice) return { selected: first, gone: null };
  const found = options.find((o) => o.value === choice.value);
  if (found) return { selected: found, gone: null };
  const instead = first ? ` “${first.label}” is chosen instead.` : '';
  return { selected: first, gone: `“${choice.label}” is not available any more.${instead}` };
}

/**
 * What the form says under *Where* about the chosen target, and only about it (VM-2769). `merge` = the project's
 * `terminal.merge`, undefined while it loads.
 */
export function targetHint(
  target: { kind: Terminal['kind'] },
  { takenOver = false, merge }: { takenOver?: boolean; merge?: string | undefined } = {},
): string {
  switch (target.kind) {
    case 'workspace':
      if (merge === 'auto') return 'A new branch; your changes are merged when you close it.';
      if (merge === 'manual') return 'A new branch; it is pushed when you close it, and merging it is up to you.';
      return 'A new branch; your changes are committed when you close it.';
    case 'run':
      return takenOver ? 'You took this run over, so you can type here.' : 'Read-only until you take the run over.';
    case 'node':
      return 'A shell on the node itself, outside any container. Its use is recorded in Activity.';
    default:
      return 'A shell inside this running container.';
  }
}
