/**
 * Claude "Log in here" (task 545, SPEC §17.30.1): `claude setup-token` runs in a throwaway run-image container on this
 * node — inside a pty from util-linux `script` (the CLI is an Ink app and needs a terminal), `HOME=/tmp`, no account
 * mounted — so the owner can create a long-lived Claude token without a terminal of their own. As soon as the CLI
 * printed its authorize URL it goes back to the master; the owner signs in, pastes the code shown, the master sends
 * it here, we type it into the CLI and return the token it prints to the master only (it is never logged, and the
 * output kept for error messages has it removed). The container is stopped when the token arrived, on cancel, or when
 * the login expires.
 */
import type { Runtime, RuntimeHandle } from '@vibem/shared';
import { managedLabels, VIBEM_LABELS } from '@vibem/shared/node';
import type { NodeDataDir } from './data-dir.js';
import { OOM_MARKER, PIDS_MARKER } from './docker/runtime.js';

const MARKERS = [PIDS_MARKER, OOM_MARKER];

/** Claude's authorize code is short-lived; the container is stopped after this. */
export const SETUP_TOKEN_TTL_MS = 15 * 60_000;
/** How long the CLI may take to print the URL (image start + CLI start on a Pi). */
export const SETUP_TOKEN_PROMPT_TIMEOUT_MS = 60_000;
/** How long the CLI may take to exchange the code for the token. */
export const SETUP_TOKEN_CODE_TIMEOUT_MS = 60_000;
/** Pending logins per node (each holds a container). */
export const SETUP_TOKEN_MAX_PENDING = 3;

/** The pty is wide so the URL and the token never wrap. */
const SHELL = 'stty cols 500 rows 50 2>/dev/null; exec claude setup-token';

// eslint-disable-next-line no-control-regex
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex
const CURSOR_FORWARD = /\u001b\[\d*C/g;
// eslint-disable-next-line no-control-regex
const CSI = /\u001b(?:\[[0-9;?<>=]*[ -/]*[@-~]|[78=>c])/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const AUTHORIZE_URL = /https:\/\/[^\s"'<>]+\/oauth\/authorize\?[^\s"'<>]+/;
/** Claude long-lived OAuth tokens: `sk-ant-oat01-…`. */
export const SETUP_TOKEN_RE = /sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}/;

/** A line of pty output as plain text: OSC (hyperlinks keep their visible text), cursor moves as spaces. */
export function plainLine(line: string): string {
  return line.replace(OSC, '').replace(CURSOR_FORWARD, ' ').replace(CSI, '').replace(CONTROL, '').trimEnd();
}

/** The authorize URL in the CLI's output so far, or undefined. */
export function parseSetupTokenUrl(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const url = AUTHORIZE_URL.exec(plainLine(line))?.[0];
    if (url) return url;
  }
  return undefined;
}

export interface SetupTokenOptions {
  runtime: Runtime;
  image: string;
  dataDir: Pick<NodeDataDir, 'sessionData'>;
  user?: string;
  nodeId?: string;
  now?: () => number;
  ttlMs?: number;
  promptTimeoutMs?: number;
  codeTimeoutMs?: number;
  log?: (msg: string) => void;
  /**
   * Installs the Claude CLI into the data dir when this node has none yet (VM-1851: first use, like a run's, task
   * 259); resolves with the installed version, or null when it was there. Absent: the image's CLI or none.
   */
  ensureCli?: () => Promise<string | null>;
}

/** Error with a lower-case code the node channel passes on. */
function coded(code: 'busy' | 'no_prompt' | 'failed' | 'not_found' | 'bad_code', message: string): Error {
  return Object.assign(new Error(message), { code });
}

interface Login {
  handle: RuntimeHandle;
  /** Plain output lines (token-free), newest last, at most 200. */
  lines: string[];
  token?: string;
  exited: boolean;
  /** Wakes a waiting `code()` on new output or exit. */
  wake?: () => void;
  timer: NodeJS.Timeout;
  submitted: boolean;
}

export class SetupTokenLogins {
  private readonly logins = new Map<string, Login>();
  private readonly now: () => number;

  constructor(private readonly opts: SetupTokenOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Pending logins (tests, shutdown). */
  get pending(): number {
    return this.logins.size;
  }

  /** Starts `claude setup-token` and resolves with its authorize URL. */
  async start(loginId: string): Promise<{ url: string; expires_at: string }> {
    if (this.logins.has(loginId)) throw coded('busy', `login ${loginId} is already running`);
    if (this.logins.size >= SETUP_TOKEN_MAX_PENDING) {
      throw coded('busy', `${this.logins.size} Claude logins are already waiting on this node; finish or cancel one`);
    }
    // First use of the CLI on this node (VM-1851): no image carries it, a fresh node has not installed it yet.
    if (this.opts.ensureCli) {
      try {
        const installed = await this.opts.ensureCli();
        if (installed) this.opts.log?.(`claude setup-token ${loginId}: installed claude ${installed} (first use)`);
      } catch (err) {
        throw coded('failed', `installing the Claude CLI failed: ${(err as Error).message}`.slice(0, 1000));
      }
    }
    const session = await this.opts.dataDir.sessionData({});
    const ttl = this.opts.ttlMs ?? SETUP_TOKEN_TTL_MS;
    const handle = await this.opts.runtime.start({
      runId: `setup-token-${loginId.toLowerCase()}`,
      image: this.opts.image,
      argv: ['script', '-qfec', SHELL, '/dev/null'],
      env: { ...session.env, HOME: '/tmp', TERM: 'xterm-256color', BROWSER: 'true' },
      cwd: '/tmp',
      mounts: session.mounts,
      stdinOpen: true,
      limits: { memoryMb: 512, cpus: 1, pids: 256 },
      labels: {
        ...managedLabels({ kind: 'job', createdBy: 'owner' }),
        ...(this.opts.nodeId ? { [VIBEM_LABELS.node]: this.opts.nodeId } : {}),
      },
      ...(this.opts.user ? { user: this.opts.user } : {}),
    });
    const login: Login = {
      handle,
      lines: [],
      exited: false,
      submitted: false,
      timer: setTimeout(() => void this.end(loginId), ttl),
    };
    this.logins.set(loginId, login);
    let url: string | undefined;
    let promptDone!: () => void;
    const prompted = new Promise<void>((resolve) => (promptDone = resolve));
    void (async () => {
      try {
        for await (const raw of handle.output()) {
          const line = plainLine(raw);
          const token = SETUP_TOKEN_RE.exec(line)?.[0];
          if (token && login.submitted) login.token = token;
          // Never keep the token in the output used for messages.
          const safe = line.replace(new RegExp(SETUP_TOKEN_RE.source, 'g'), '[token]');
          // The run image's entrypoint markers (pids, OOM; VM-758) are bookkeeping, never part of a message (VM-1853).
          if (safe.trim() && !MARKERS.some((m) => safe.includes(m))) login.lines.push(safe);
          if (login.lines.length > 200) login.lines.shift();
          if (!url) {
            url = parseSetupTokenUrl([line]);
            if (url) promptDone();
          }
          login.wake?.();
        }
        await handle.wait();
      } catch {
        // The container is gone; the waiting side reports it.
      } finally {
        login.exited = true;
        promptDone();
        login.wake?.();
        // A login that ended by itself (expired, CLI error) is forgotten unless a `code()` still waits on it.
        if (!login.submitted) this.forget(loginId, login);
      }
    })();
    const timeout = new Promise<'timeout'>((resolve) => {
      const t = setTimeout(() => resolve('timeout'), this.opts.promptTimeoutMs ?? SETUP_TOKEN_PROMPT_TIMEOUT_MS);
      void prompted.then(() => clearTimeout(t));
    });
    await Promise.race([prompted, timeout]);
    if (!url) {
      const tail = login.lines.slice(-3).join(' | ');
      const exited = login.exited;
      await this.end(loginId);
      throw coded(
        exited ? 'failed' : 'no_prompt',
        exited
          ? `claude setup-token ended without a sign-in URL${tail ? `: ${tail}` : ''}`.slice(0, 1000)
          : 'claude setup-token printed no sign-in URL in time',
      );
    }
    this.opts.log?.(`claude setup-token ${loginId} waits for the owner's code`);
    return { url, expires_at: new Date(this.now() + ttl).toISOString() };
  }

  /** Types the owner's code into the CLI and resolves with the token it printed; the login ends either way. */
  async code(loginId: string, code: string): Promise<{ token: string }> {
    const login = this.logins.get(loginId);
    if (!login || login.exited) throw coded('not_found', `the Claude login ${loginId} is not waiting (expired?)`);
    if (login.submitted) throw coded('busy', `a code for login ${loginId} is already being checked`);
    login.submitted = true;
    const before = login.lines.length;
    try {
      const clean = code.trim().replace(/[\r\n]/g, '');
      if (!login.handle.write?.(clean)) throw coded('failed', 'the login container does not take input any more');
      // Ink reads a paste and the Enter key as separate events.
      await new Promise((r) => setTimeout(r, 150));
      login.handle.write(`\r`);
      const deadline = this.now() + (this.opts.codeTimeoutMs ?? SETUP_TOKEN_CODE_TIMEOUT_MS);
      while (!login.token && !login.exited && this.now() < deadline) {
        await new Promise<void>((resolve) => {
          login.wake = resolve;
          setTimeout(resolve, 250);
        });
      }
      if (login.token) {
        this.opts.log?.(`claude setup-token ${loginId} produced a token`);
        return { token: login.token };
      }
      const said = login.lines
        .slice(before)
        .filter((l) => !l.includes('Paste code here'))
        .slice(-3)
        .join(' | ');
      throw coded(
        'bad_code',
        `claude setup-token did not accept the code${said ? `: ${said}` : ''}; start the login again`.slice(0, 1000),
      );
    } finally {
      await this.end(loginId);
    }
  }

  /** Stops a pending login (cancel); false when there is none. */
  async cancel(loginId: string): Promise<boolean> {
    if (!this.logins.has(loginId)) return false;
    await this.end(loginId);
    return true;
  }

  /** Stops every pending login (node shutdown). */
  async close(): Promise<void> {
    await Promise.all([...this.logins.keys()].map((id) => this.end(id)));
  }

  private async end(loginId: string): Promise<void> {
    const login = this.logins.get(loginId);
    if (!login) return;
    this.forget(loginId, login);
    if (!login.exited) await login.handle.stop(2000).catch(() => undefined);
  }

  private forget(loginId: string, login: Login): void {
    clearTimeout(login.timer);
    if (this.logins.get(loginId) === login) this.logins.delete(loginId);
  }
}
