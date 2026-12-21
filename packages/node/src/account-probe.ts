/**
 * Account limits refresh (task 541, SPEC §17.30.1): one cheap provider call with an account — the conformance prompt
 * ("reply OK"), the cheapest model, the lowest effort — in a throwaway run-image container, only to read the limit
 * windows the provider reports (Claude: `rate_limit_event` on stdout; Codex: the session rollout under CODEX_HOME,
 * task 540). A node login runs under its single-writer lock and never waits for a session (busy → error `busy`); a
 * vault account's credential (e.g. a Claude setup token) arrives from the master with `secrets.request` on the probe
 * id and lives only in the container's env.
 */
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import type { AccountProbeResult, AgentEvent, ProviderAdapter, Runtime } from '@vibem/shared';
import { managedLabels, VIBEM_LABELS } from '@vibem/shared/node';
import { codexRateWindows } from './codex-limits.js';
import {
  CONFORMANCE_EFFORT,
  CONFORMANCE_MODELS,
  CONFORMANCE_PROMPT,
  CONFORMANCE_TIMEOUT_MS,
  type ConformanceTool,
} from './conformance.js';
import { AccountBusyError, type AccountLocks, type NodeDataDir } from './data-dir.js';

export interface AccountProbeInput {
  probeId: string;
  account: { id: string; name: string; node_login: boolean };
  provider: ConformanceTool;
}

export interface AccountProbeOptions {
  runtime: Runtime;
  image: string;
  dataDir: Pick<NodeDataDir, 'sessionData' | 'accountDir'>;
  locks: Pick<AccountLocks, 'acquire'>;
  user?: string;
  nodeId?: string;
  models?: Partial<Record<ConformanceTool, string>>;
  timeoutMs?: number;
  adapters?: Partial<Record<ConformanceTool, ProviderAdapter>>;
}

/** Error with a lower-case code the node channel passes on (`busy`, `no_login`). */
function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Runs the probe. `secrets` fetches the session env of the probe from the master (vault accounts only). Resolves with
 * the windows the provider reported; a call that failed resolves `failed` with the reason (and `auth_failed` when the
 * provider refused the credential). Rejects only when nothing could run (busy login, missing login, no secrets).
 */
export async function probeAccount(
  input: AccountProbeInput,
  secrets: () => Promise<Record<string, string>>,
  opts: AccountProbeOptions,
): Promise<AccountProbeResult> {
  const { provider, account } = input;
  const id = `probe-${input.probeId.toLowerCase()}`;
  let release: (() => Promise<void>) | undefined;
  let codexHome: string | undefined;
  try {
    let session: { mounts: Parameters<Runtime['start']>[0]['mounts']; env: Record<string, string> };
    if (account.node_login) {
      const key = await loginKey(opts.dataDir, account, provider);
      if (!key) throw coded('no_login', `account ${account.name} has no ${provider} login on this node`);
      let lease;
      try {
        lease = await opts.locks.acquire(key, id, { timeoutMs: 0 });
      } catch (err) {
        if (err instanceof AccountBusyError) {
          throw coded('busy', `account ${account.name} is in use by a session on this node; try again when it ends`);
        }
        throw err;
      }
      release = () => lease.release();
      session = await opts.dataDir.sessionData({ account: lease, provider });
      if (provider === 'codex') codexHome = join(opts.dataDir.accountDir(key), 'codex');
    } else {
      const env = await secrets();
      const base = await opts.dataDir.sessionData({});
      session = { mounts: base.mounts, env: { ...base.env, ...env } };
    }
    const adapter = opts.adapters?.[provider] ?? (provider === 'claude' ? new ClaudeCodeAdapter() : new CodexAdapter());
    const cmd = adapter.command({
      runId: id,
      prompt: CONFORMANCE_PROMPT,
      model: opts.models?.[provider] ?? CONFORMANCE_MODELS[provider],
      effort: CONFORMANCE_EFFORT[provider],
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
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void handle.stop(2000).catch(() => undefined);
    }, opts.timeoutMs ?? CONFORMANCE_TIMEOUT_MS);
    const events: AgentEvent[] = [];
    let exitCode: number | null;
    try {
      for await (const line of handle.output()) if (events.length < 5000) events.push(...adapter.parse(line));
      exitCode = (await handle.wait()).exitCode;
    } finally {
      clearTimeout(timer);
    }
    if (codexHome) {
      const thread = events.findLast((e) => e.kind === 'session');
      const rollout = thread?.kind === 'session' ? await codexRateWindows(codexHome, thread.sessionId) : null;
      if (rollout) events.push(rollout);
    }
    return summarise(events, exitCode, timedOut);
  } finally {
    await release?.();
  }
}

/** The outcome of the call's events: the newest report per window; failed without a successful result. */
export function summarise(
  events: readonly AgentEvent[],
  exitCode: number | null,
  timedOut = false,
): AccountProbeResult {
  const byName = new Map<string, AccountProbeResult['windows'][number]>();
  for (const ev of events) {
    if (ev.kind !== 'rate_windows') continue;
    for (const w of ev.windows) byName.set(w.name, { ...w });
  }
  const windows = [...byName.values()].slice(0, 20);
  const auth = events.find((e) => e.kind === 'error' && e.reason === 'auth');
  if (auth?.kind === 'error') {
    return { status: 'failed', reason: auth.message.slice(0, 1000), auth_failed: true, windows };
  }
  const limit = events.findLast((e) => e.kind === 'limit');
  const result = events.findLast((e) => e.kind === 'result');
  if (result?.kind === 'result' && result.ok) return { status: 'ok', windows };
  // A limit hit still tells the windows (they are the point of the call).
  if (limit?.kind === 'limit') return { status: windows.length ? 'ok' : 'failed', reason: limit.message, windows };
  const error = events.findLast((e) => e.kind === 'error');
  const reason = timedOut
    ? 'the call timed out'
    : error?.kind === 'error'
      ? error.message
      : `the call ended without a result (exit ${exitCode ?? 'signal'})`;
  return { status: 'failed', reason: reason.slice(0, 1000), windows };
}

/** `accounts/<id>/` or, for a login made by hand, `accounts/<name>/` (task 229) — with the provider's directory. */
export async function loginKey(
  dataDir: Pick<NodeDataDir, 'accountDir'>,
  account: { id: string; name: string },
  provider: ConformanceTool,
): Promise<string | null> {
  for (const key of [account.id, account.name]) {
    let dir: string;
    try {
      dir = dataDir.accountDir(key);
    } catch {
      continue; // a name that is not a valid directory name
    }
    if ((await stat(join(dir, provider)).catch(() => null))?.isDirectory()) return key;
  }
  return null;
}
