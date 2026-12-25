/**
 * What the Details sheet shows of a container (VM-2849), read from Docker's inspect data. Values that look like secrets
 * never reach the sheet, its raw data included: `maskInspect` runs first.
 */
import { REDACTED, Redactor } from '@vibem/shared';
import { bytes } from './model.js';

export const HIDDEN = '(hidden)';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === 'string');

/** Words in a name that make its value a secret; `KEY`, `AUTH` and the short ones only as a word of their own. */
const SECRET_WORD =
  /token|secret|passw|passphrase|credential|cookie|private|api_?key|access_?key|pass$|(?:^|[^a-z])(?:pass|pwd|pat|auth|keys?|jwt|dsn|pin|otp|salt|bearer|signature)(?:$|[^a-z])/i;
/** The working directory, not a password. */
const NOT_SECRET = new Set(['PWD', 'OLDPWD']);

export function secretName(name: string): boolean {
  // `apiToken`, `dbPass` → words.
  return !NOT_SECRET.has(name) && SECRET_WORD.test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
}

/** The shapes the master redacts, and some more; the browser knows no vault values. */
const shapes = new Redactor();
const MORE_SHAPES = /\b(?:github_pat_|glpat-|xox[abprs]-|npm_|AKIA|AIza|[sr]k_(?:live|test)_)[\w-]{8,}/g;

/** Text without the secrets it may carry: passwords in URLs, `NAME=value` and `--name value` of a secret, tokens. */
export function maskText(text: string): string {
  return shapes
    .redactString(text)
    .replaceAll(REDACTED, HIDDEN)
    .replace(MORE_SHAPES, HIDDEN)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*(?:@[^\s/?#@]*)*@/gi, `$1${HIDDEN}@`)
    .replace(/(authorization:\s*(?:\w+\s+)?)[^\s"']+/gi, `$1${HIDDEN}`)
    .replace(/([A-Za-z_][\w.-]*)=("[^"]*"|'[^']*'|[^\s&;"']+)/g, (all, name: string) =>
      secretName(name) ? `${name}=${HIDDEN}` : all,
    )
    .replace(/(--?([A-Za-z][\w-]*)\s+)(?!-)("[^"]*"|'[^']*'|\S+)/g, (all, flag: string, name: string) =>
      secretName(name) ? `${flag}${HIDDEN}` : all,
    );
}

/** A long run of mixed letters and digits: a key by its looks. */
const RANDOM = /^(?=.*\d)(?=.*[A-Za-z])[\w+/=-]{32,}$/;

/** One `NAME=value` of the environment. */
export function maskEnv(entry: string): string {
  const at = entry.indexOf('=');
  if (at < 0) return entry;
  const name = entry.slice(0, at);
  const value = entry.slice(at + 1);
  if (!value) return entry;
  const path = value.startsWith('/');
  return secretName(name) || (!path && RANDOM.test(value)) ? `${name}=${HIDDEN}` : `${name}=${maskText(value)}`;
}

/** The words of a command: also the value in the word after `--password`. */
export function maskArgs(args: readonly string[]): string[] {
  return args.map((a, i) => {
    const flag = /^--?([A-Za-z][\w-]*)$/.exec(args[i - 1] ?? '')?.[1];
    return flag && secretName(flag) && !a.startsWith('-') ? HIDDEN : maskText(a);
  });
}

/** Lists of words of one command in the inspect data. */
const ARGS = new Set(['Args', 'Cmd', 'Entrypoint', 'Test', 'Shell']);

/** Docker's data with every value that looks like a secret replaced. */
export function maskInspect(data: unknown, key = ''): unknown {
  if (typeof data === 'string') return maskText(data);
  if (Array.isArray(data)) {
    if (key === 'Env') return data.map((e) => (typeof e === 'string' ? maskEnv(e) : e));
    if (ARGS.has(key) && data.every((e) => typeof e === 'string')) return maskArgs(data as string[]);
    return data.map((e) => maskInspect(e));
  }
  if (!data || typeof data !== 'object') return data;
  return Object.fromEntries(
    Object.entries(data).map(([k, v]) => [k, typeof v === 'string' && v && secretName(k) ? HIDDEN : maskInspect(v, k)]),
  );
}

/** A word of a command as a shell takes it. */
const quoted = (a: string) => (a === HIDDEN || /^[\w@%+=:,./()-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

export interface ContainerDetails {
  image: string;
  command: string;
  workdir: string;
  user: string;
  state: string;
  startedAt: string | null;
  finishedAt: string | null;
  restarts: string;
  limits: [string, string][];
  mounts: { target: string; source: string; readOnly: boolean }[];
  networks: { name: string; address: string }[];
  env: [string, string][];
  labels: [string, string][];
}

/** Docker's "never" is year 1. */
const time = (v: unknown) => (str(v) && !str(v).startsWith('0001-') ? str(v) : null);

function stateText(state: Json): string {
  const health = str(obj(state.Health).Status);
  const status = str(state.Status) || 'unknown';
  return [
    status === 'exited' ? `exited with code ${num(state.ExitCode)}` : status,
    health && health !== 'none' ? health : '',
    state.OOMKilled === true ? 'killed: out of memory' : '',
    str(state.Error),
  ]
    .filter(Boolean)
    .join(' · ');
}

function limitsOf(host: Json): [string, string][] {
  const memory = num(host.Memory);
  const swap = num(host.MemorySwap);
  const cpus = num(host.NanoCpus) / 1e9 || (num(host.CpuPeriod) ? num(host.CpuQuota) / num(host.CpuPeriod) : 0);
  const pids = num(host.PidsLimit);
  return [
    ['Memory', memory ? bytes(memory) : 'no limit'],
    // Docker counts memory and swap together; -1 = unlimited, 0 = as much swap as memory.
    ...(memory && swap
      ? ([['Swap', swap < 0 ? 'no limit' : swap > memory ? bytes(swap - memory) : 'none']] as [string, string][])
      : []),
    ['CPUs', cpus > 0 ? String(Math.round(cpus * 100) / 100) : 'no limit'],
    ['Processes', pids > 0 ? String(pids) : 'no limit'],
  ];
}

/** The sheet's fields from data `maskInspect` went over. */
export function containerDetails(masked: unknown): ContainerDetails {
  const d = obj(masked);
  const config = obj(d.Config);
  const host = obj(d.HostConfig);
  const state = obj(d.State);
  const restart = obj(host.RestartPolicy);
  const policy = str(restart.Name);
  const count = num(d.RestartCount);
  const pairs = (v: unknown) =>
    Object.entries(obj(v))
      .map(([k, x]) => [k, String(x)] as [string, string])
      .sort((a, b) => a[0].localeCompare(b[0]));
  return {
    image: str(config.Image) || str(d.Image),
    command: [str(d.Path), ...strings(d.Args)].filter(Boolean).map(quoted).join(' '),
    workdir: str(config.WorkingDir),
    user: str(config.User),
    state: stateText(state),
    startedAt: time(state.StartedAt),
    finishedAt: state.Running === true ? null : time(state.FinishedAt),
    restarts: `${!policy || policy === 'no' ? 'never restarts by itself' : policy}${count ? ` · restarted ${count}×` : ''}`,
    limits: limitsOf(host),
    mounts: list(d.Mounts)
      .map(obj)
      .map((m) => ({
        target: str(m.Destination),
        source: str(m.Type) === 'volume' ? `volume ${str(m.Name)}` : str(m.Source) || str(m.Type),
        readOnly: m.RW === false,
      })),
    networks: Object.entries(obj(obj(d.NetworkSettings).Networks)).map(([name, n]) => ({
      name,
      address: str(obj(n).IPAddress),
    })),
    env: strings(config.Env).map((e) => {
      const at = e.indexOf('=');
      return at < 0 ? [e, ''] : [e.slice(0, at), e.slice(at + 1)];
    }),
    labels: pairs(config.Labels),
  };
}
