/**
 * Format-drift conformance after a tool update (SPEC §17.31, task 217). When the master asks for it (`tools.update`
 * with `conformance: true`, config `tools.conformance: on`) and the node holds a login of the provider
 * (`accounts/<account>/<provider>/` with the credential file), a successful update of `claude` or `codex` is followed
 * by **one** cheap real call of the new version — a one-word prompt at the lowest effort, in a throwaway run-image
 * container with the account mounted under its single-writer lock, exactly the argv sessions use — and its output is
 * checked against the mock's output schema (`checkConformance` of `@vibem/agent-adapters`). The outcome travels back
 * in the update's result; drift makes the master open an inbox item.
 *
 * Nothing runs without a node login (vault credentials such as a Claude setup token are not on the node) or while
 * every login of the provider is in use by a session (`skipped`). A call that fails without drift (auth, limit, no
 * result) is `failed`: inconclusive, logged, no inbox item.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ClaudeCodeAdapter, CodexAdapter, checkConformance, formatDrift } from '@vibem/agent-adapters';
import type { Runtime } from '@vibem/shared';
import { managedLabels, VIBEM_LABELS } from '@vibem/shared/node';
import { AccountBusyError, type AccountLocks, type NodeDataDir } from './data-dir.js';
import { CREDENTIAL_FILES } from './metrics.js';

/** Tools with a conformance check: the provider CLIs the mocks stand in for. */
export const CONFORMANCE_TOOLS = ['claude', 'codex'] as const;
export type ConformanceTool = (typeof CONFORMANCE_TOOLS)[number];
export const isConformanceTool = (name: string): name is ConformanceTool =>
  (CONFORMANCE_TOOLS as readonly string[]).includes(name);

/** The cheap real call: one word back, nothing else. */
export const CONFORMANCE_PROMPT = 'Reply with the single word OK and nothing else. Do not use any tools.';
/** Cheapest models per CLI (`VIBEM_CONFORMANCE_MODEL_CLAUDE` / `_CODEX` override on the node). */
export const CONFORMANCE_MODELS: Readonly<Record<ConformanceTool, string>> = { claude: 'haiku', codex: 'gpt-6-luna' };
/** Lowest effort each CLI accepts for these models. */
export const CONFORMANCE_EFFORT: Readonly<Record<ConformanceTool, string>> = { claude: 'low', codex: 'low' };
export const CONFORMANCE_TIMEOUT_MS = 120_000;
/** Drift lines kept in the result (the inbox item lists them). */
const MAX_DRIFT_LINES = 50;

/** Outcome of the conformance check of one updated tool version (`ToolChange.conformance`). */
export interface ToolConformance {
  status: 'ok' | 'drift' | 'skipped' | 'failed';
  /** Account directory the call used. */
  account?: string;
  /** JSON events the CLI printed. */
  events?: number;
  /** Drift found (`formatDrift` lines, at most 50). */
  drift?: string[];
  /** Why it was skipped or failed. */
  reason?: string;
}

export interface ConformanceCall {
  tool: ConformanceTool;
  version: string;
  /** Directory name under `accounts/`. */
  account: string;
}

/** Runs one real call; rejects with {@link AccountBusyError} when the account is in use (the next one is tried). */
export interface ConformanceRunner {
  run(call: ConformanceCall): Promise<{ lines: string[]; exitCode: number | null }>;
}

export interface ToolConformanceOptions {
  runner: ConformanceRunner;
  /** Accounts (directory names) holding a login of the provider. */
  accounts: (tool: ConformanceTool) => Promise<string[]>;
  log?: (msg: string) => void;
}

/**
 * The conformance check of `tool` `version` (null for tools without one): the first account that is free runs the
 * call, its output is compared with the mock's output schema.
 */
export async function checkToolConformance(
  tool: string,
  version: string,
  opts: ToolConformanceOptions,
): Promise<ToolConformance | null> {
  if (!isConformanceTool(tool)) return null;
  const accounts = await opts.accounts(tool).catch(() => [] as string[]);
  if (accounts.length === 0) return { status: 'skipped', reason: `no ${tool} login on this node` };
  for (const account of accounts) {
    let out: { lines: string[]; exitCode: number | null };
    try {
      out = await opts.runner.run({ tool, version, account });
    } catch (err) {
      if (err instanceof AccountBusyError) continue;
      return { status: 'failed', account, reason: message(err).slice(0, 500) };
    }
    const result = evaluate(tool, out.lines, out.exitCode);
    opts.log?.(
      `conformance ${tool} ${version} (${account}): ${result.status}` +
        (result.drift ? ` — ${result.drift.join('; ')}` : result.reason ? ` — ${result.reason}` : ''),
    );
    return { account, ...result };
  }
  return { status: 'skipped', reason: `every ${tool} login on this node is in use by a session` };
}

/** Drift wins; without drift a call that ended in an error or without a result is inconclusive (`failed`). */
export function evaluate(
  tool: ConformanceTool,
  lines: readonly string[],
  exitCode: number | null,
): Omit<ToolConformance, 'account'> {
  const report = checkConformance(tool, lines);
  if (!report.ok) {
    return { status: 'drift', events: report.events, drift: formatDrift(report.drift).slice(0, MAX_DRIFT_LINES) };
  }
  const events = lines.flatMap((l) => {
    try {
      const ev = JSON.parse(l) as unknown;
      return ev && typeof ev === 'object' && !Array.isArray(ev) ? [ev as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
  const end =
    tool === 'claude'
      ? events.findLast((e) => e.type === 'result')
      : events.findLast((e) => e.type === 'turn.completed' || e.type === 'turn.failed');
  if (!end) return { status: 'failed', events: report.events, reason: `no result (exit ${exitCode ?? 'signal'})` };
  const error =
    tool === 'claude'
      ? end.is_error === true
        ? String(end.result ?? end.subtype ?? 'error')
        : null
      : end.type === 'turn.failed'
        ? String((end.error as { message?: unknown } | undefined)?.message ?? 'turn failed')
        : null;
  if (error) return { status: 'failed', events: report.events, reason: `the call failed: ${error.slice(0, 300)}` };
  return { status: 'ok', events: report.events };
}

/** Accounts of the node data dir with the provider's credential file (only its existence is checked). */
export function nodeLogins(dataDir: Pick<NodeDataDir, 'path'>): (tool: ConformanceTool) => Promise<string[]> {
  return async (tool) => {
    const root = dataDir.path('accounts');
    const names = (await readdir(root).catch(() => [] as string[])).sort();
    const out: string[] = [];
    for (const name of names) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) continue;
      for (const file of CREDENTIAL_FILES[tool] ?? []) {
        if ((await stat(join(root, name, tool, file)).catch(() => null))?.isFile()) {
          out.push(name);
          break;
        }
      }
    }
    return out;
  };
}

/**
 * The real runner: the provider CLI of `version` (pinned on the session PATH) in a throwaway run-image container with
 * the account under its lock, memory-capped, stopped after {@link CONFORMANCE_TIMEOUT_MS}.
 */
export function containerConformanceRunner(opts: {
  runtime: Runtime;
  image: string;
  dataDir: Pick<NodeDataDir, 'sessionData'>;
  locks: Pick<AccountLocks, 'acquire'>;
  user?: string;
  nodeId?: string;
  models?: Partial<Record<ConformanceTool, string>>;
  timeoutMs?: number;
  now?: () => number;
}): ConformanceRunner {
  const now = opts.now ?? Date.now;
  return {
    async run({ tool, version, account }) {
      const id = `conformance-${tool}-${now().toString(36)}`;
      // Never waits for a session: a busy account is skipped (AccountBusyError).
      const lease = await opts.locks.acquire(account, id, { timeoutMs: 0 });
      try {
        const session = await opts.dataDir.sessionData({ account: lease, provider: tool, pins: { [tool]: version } });
        const adapter = tool === 'claude' ? new ClaudeCodeAdapter() : new CodexAdapter();
        const cmd = adapter.command({
          runId: id,
          prompt: CONFORMANCE_PROMPT,
          model: opts.models?.[tool] ?? CONFORMANCE_MODELS[tool],
          effort: CONFORMANCE_EFFORT[tool],
          cwd: '/tmp',
        });
        const handle = await opts.runtime.start({
          runId: id,
          image: opts.image,
          argv: cmd.argv,
          env: { ...session.env, ...cmd.env, HOME: '/tmp' },
          ...(cmd.stdin !== undefined ? { stdin: cmd.stdin } : {}),
          cwd: '/tmp',
          mounts: session.mounts,
          limits: { memoryMb: 1024, cpus: 1, pids: 256 },
          labels: {
            ...managedLabels({ kind: 'job', createdBy: 'system' }),
            ...(opts.nodeId ? { [VIBEM_LABELS.node]: opts.nodeId } : {}),
          },
          ...(opts.user ? { user: opts.user } : {}),
        });
        const timer = setTimeout(
          () => void handle.stop(2000).catch(() => undefined),
          opts.timeoutMs ?? CONFORMANCE_TIMEOUT_MS,
        );
        const lines: string[] = [];
        try {
          for await (const line of handle.output()) if (lines.length < 5000) lines.push(line);
          const exit = await handle.wait();
          return { lines, exitCode: exit.exitCode };
        } finally {
          clearTimeout(timer);
        }
      } finally {
        await lease.release();
      }
    },
  };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
