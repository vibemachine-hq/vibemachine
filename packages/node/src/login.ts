/**
 * Device-code login of a node account (SPEC §17.30.1, task 281): the provider's own login runs in a throwaway run-image
 * container with the account directory mounted read-write (under the account's single-writer lock, like a session)
 * and the data-dir tools on PATH. As soon as the CLI prints the verification URL and the one-time code they go back to
 * the master (which shows them to the owner); the container keeps polling until the owner confirmed in the browser or
 * the code expired, then the lock is released and the outcome reported.
 *
 * Only Codex has a headless device flow (`codex login --device-auth`); a Claude subscription uses `claude setup-token`
 * into the master's vault instead (no node login needed).
 */
import type { Runtime } from '@vibem/shared';
import { managedLabels, VIBEM_LABELS } from '@vibem/shared/node';
import type { AccountLocks, NodeDataDir } from './data-dir.js';

/** The CLI's code expires after 15 minutes; the container is stopped a little later. */
export const LOGIN_TIMEOUT_MS = 16 * 60_000;
/** How long the CLI may take to print URL and code. */
export const LOGIN_PROMPT_TIMEOUT_MS = 60_000;

export interface LoginPrompt {
  url: string;
  code: string;
  expires_at: string;
}

export interface LoginOutcome {
  ok: boolean;
  error?: string;
}

export class LoginError extends Error {
  constructor(
    message: string,
    readonly code: 'unsupported_provider' | 'busy' | 'no_prompt' | 'failed',
  ) {
    super(message);
    this.name = 'LoginError';
  }
}

export interface AccountLoginOptions {
  runtime: Runtime;
  dataDir: Pick<NodeDataDir, 'sessionData' | 'accountDir'>;
  locks: Pick<AccountLocks, 'acquire'>;
  image: string;
  /** Container user (the node's uid:gid, owner of the account files). */
  user?: string;
  /** This node's ULID: the login container carries `vibem.node` so a restarted node reaps it (task 285). */
  nodeId?: string;
  now?: () => number;
  promptTimeoutMs?: number;
  loginTimeoutMs?: number;
  log?: (msg: string) => void;
  /**
   * Installs the provider CLI into the data dir when this node has none yet (VM-1851: first use, like a run's, task
   * 259); resolves with the installed version, or null when it was there.
   */
  ensureCli?: (provider: string) => Promise<string | null>;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const URL_RE = /https?:\/\/[^\s"'<>]+/;
/** One-time codes look like `ABCD-12345`. */
const CODE_RE = /\b[A-Z0-9]{3,10}-[A-Z0-9]{3,10}\b/;

/** URL and code from the CLI's output so far (ANSI colours stripped), or undefined. */
export function parseLoginPrompt(lines: readonly string[]): { url: string; code: string } | undefined {
  const text = lines.map((l) => l.replace(ANSI, '')).join('\n');
  const url = URL_RE.exec(text)?.[0];
  const code = url ? CODE_RE.exec(text.slice(text.indexOf(url) + url.length))?.[0] : undefined;
  return url && code ? { url, code } : undefined;
}

export class AccountLogin {
  private readonly now: () => number;

  constructor(private readonly opts: AccountLoginOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Starts the login of the account (`key` = its directory name under `accounts/`, the account ULID or name) and
   * resolves with URL + code; `onDone` gets the outcome when the CLI exits.
   */
  async start(key: string, provider: string, onDone: (outcome: LoginOutcome) => void): Promise<LoginPrompt> {
    if (provider !== 'codex') {
      throw new LoginError(
        `${provider} has no device login on nodes; a Claude subscription uses \`claude setup-token\` stored in the ` +
          'vault (`vibem secret set CLAUDE_SETUP_TOKEN`, `vibem account set <a> --secret CLAUDE_SETUP_TOKEN`)',
        'unsupported_provider',
      );
    }
    // First use of the CLI on this node (VM-1851), before the account lock: an install may take minutes.
    if (this.opts.ensureCli) {
      try {
        const installed = await this.opts.ensureCli(provider);
        if (installed) this.opts.log?.(`login of ${key}: installed ${provider} ${installed} (first use)`);
      } catch (err) {
        throw new LoginError(
          `installing the ${provider} CLI failed: ${(err as Error).message}`.slice(0, 1000),
          'failed',
        );
      }
    }
    let lease;
    try {
      lease = await this.opts.locks.acquire(key, `login-${this.now()}`, { timeoutMs: 5000 });
    } catch {
      throw new LoginError(`account ${key} is in use by a session on this node; try again when it ends`, 'busy');
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lease.release();
    };
    try {
      const session = await this.opts.dataDir.sessionData({ account: lease, provider: 'codex' });
      const handle = await this.opts.runtime.start({
        runId: `login-${key
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, '-')
          .slice(0, 30)}-${this.now().toString(36)}`,
        image: this.opts.image,
        argv: ['codex', 'login', '--device-auth'],
        env: { ...session.env, HOME: '/tmp' },
        cwd: '/tmp',
        mounts: session.mounts,
        limits: { memoryMb: 512, cpus: 1, pids: 256 },
        labels: {
          ...managedLabels({ kind: 'job', createdBy: 'owner' }),
          ...(this.opts.nodeId ? { [VIBEM_LABELS.node]: this.opts.nodeId } : {}),
        },
        ...(this.opts.user ? { user: this.opts.user } : {}),
      });
      const lines: string[] = [];
      let promptResolve!: (p: LoginPrompt) => void;
      let promptReject!: (e: Error) => void;
      const prompt = new Promise<LoginPrompt>((resolve, reject) => {
        promptResolve = resolve;
        promptReject = reject;
      });
      let prompted = false;
      const promptTimer = setTimeout(() => {
        if (prompted) return;
        promptReject(new LoginError('the login CLI printed no verification URL and code in time', 'no_prompt'));
        void handle.stop(2000).catch(() => undefined);
      }, this.opts.promptTimeoutMs ?? LOGIN_PROMPT_TIMEOUT_MS);
      const loginTimer = setTimeout(
        () => void handle.stop(2000).catch(() => undefined),
        this.opts.loginTimeoutMs ?? LOGIN_TIMEOUT_MS,
      );
      void (async () => {
        try {
          for await (const line of handle.output()) {
            if (lines.length < 200) lines.push(line);
            if (!prompted) {
              const found = parseLoginPrompt(lines);
              if (found) {
                prompted = true;
                promptResolve({ ...found, expires_at: new Date(this.now() + 15 * 60_000).toISOString() });
              }
            }
          }
          const exit = await handle.wait();
          const tail = lines
            .slice(-3)
            .map((l) => l.replace(ANSI, '').trim())
            .filter(Boolean)
            .join(' | ');
          if (!prompted) {
            promptReject(new LoginError(`the login CLI exited (${exit.exitCode ?? exit.signal}): ${tail}`, 'failed'));
          } else {
            onDone(
              exit.exitCode === 0
                ? { ok: true }
                : { ok: false, error: `exit ${exit.exitCode ?? exit.signal}: ${tail}`.slice(0, 500) },
            );
          }
        } catch (err) {
          if (!prompted) promptReject(err as Error);
          else onDone({ ok: false, error: (err as Error).message.slice(0, 500) });
        } finally {
          clearTimeout(promptTimer);
          clearTimeout(loginTimer);
          release();
          this.opts.log?.(`login of ${key} ended`);
        }
      })();
      return await prompt;
    } catch (err) {
      release();
      throw err;
    }
  }
}
