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

/**
 * URLs whose path is the secret: Slack, Discord, Teams, Zapier and other webhooks. The name is looked for ahead, once
 * per URL: `hooks.hooks.…` would else be read again from each one.
 */
const HOOK_HOST = /(https?:\/\/(?=(?:[\w.-]+\.)?(?:hooks|webhook)\.[\w.-])[\w.-]+(?::\d+)?\/)[^\s"'<>]+/gi;
/**
 * `/webhook/<key>`; n8n also has `/webhook-test/` and `/webhook-waiting/`. Any other URL matches too, without `$1`, so
 * the search goes on behind it: `https://https://…` would else be read to its end from each one (VM-3064).
 */
const HOOK_PATH = /(https?:\/\/[^\s"'<>?#]*\/webhooks?(?:-test|-waiting)?\/)[^\s"'<>]+|https?:\/\/[^\s"'<>?#]*/gi;
const BOT_PATH = /(https?:\/\/[^\s"'<>/]+\/bot)\d+:[\w-]+/gi;

/** The URL in a variable, label or flag whose name says webhook: its path is the key, the host tells which one it is. */
function maskHook(name: string, value: string): string | null {
  const m = /webhook/i.test(name) && /^(["']?https?:\/\/[^\s/?#]+[/?])[^]*?(["']?)$/i.exec(value);
  return m && m[0].length > m[1]!.length + m[2]!.length ? `${maskShapes(m[1]!)}${HIDDEN}${m[2]}` : null;
}

/** `name=`, also `name = ` as a config file has it. Bounded: a long value without spaces would take seconds. */
const PAIR = /([A-Za-z_][\w.-]{0,100})(?:[ \t]{1,8}={1,3}[ \t]{0,8}|=[ \t]{0,8})/g;
/** With a space before the `=` the value goes on to the end of the line, else to the next space. */
const WIDE_VALUE = /"[^"]*"|'[^']*'|[^\s;"'][^\r\n;"']*/y;
const VALUE = /"[^"]*"|'[^']*'|[^\s&;"']+/y;
const URL_START = /["']?https?:\/\//iy;

/** The values of secret names hidden; the search goes on inside the others: `user = a password = b`. */
function maskPairs(text: string): string {
  let out = '';
  let done = 0;
  for (const m of text.matchAll(PAIR)) {
    const at = m.index + m[0].length;
    if (m.index < done) continue;
    const name = m[1]!;
    const secret = secretName(name);
    // Read a value only where it may be hidden: in `a=a=a=…` each one goes on to the end of the text.
    URL_START.lastIndex = at;
    if (!secret && !(/webhook/i.test(name) && URL_START.test(text))) continue;
    const value = /[ \t]/.test(m[0][name.length]!) ? WIDE_VALUE : VALUE;
    value.lastIndex = at;
    const found = value.exec(text)?.[0];
    const hidden = found && (secret ? HIDDEN : maskHook(name, found));
    if (!found || !hidden) continue;
    out += text.slice(done, at) + hidden;
    done = at + found.length;
  }
  return out + text.slice(done);
}

/** Password hashes of htpasswd and crypt; Compose writes `$$` for `$`. */
const HASH = /\${1,2}(?:apr1|2[abxy]|argon2(?:id?|d))\$[^\s,"':]+|\${1,2}[156y]\$[^\s,"':]{8,}|\{S?SHA\d*\}[\w+/=]+/g;

/** `"name": value` of JSON, its quotes escaped or not; a value cut off before its closing quote too. */
const JSON_PAIR =
  /(?<!\\)(\\*["'])([A-Za-z_][\w.-]*)\1(\s*:\s*)(?:(\\*["'])(?:[\s\S]*?(?<!\\)\4|[\s\S]*$)|\[[^\]]*(?:\]|$)|(?!(?:true|false|null)\b)[^\s,{}[\]"'\\]+)/g;

/** `Name: value` of a header or YAML; without a space only for `X-…`, else an image `auth:1.2` would be one. */
const HEADER = /(?<![\w./-])(?:([A-Za-z][\w-]*)(:[ \t]+)[^\s"'][^"'\r\n]*|(x-[\w-]*)(:)[^\s"']+)/gi;
/** Too common before a colon in a message ("auth: permission denied"). */
const NOT_HEADER = /^(?:auth|keys?|pin|signature)$/i;

/** Text without the secrets it may carry: passwords in URLs, `NAME=value` and `--name value` of a secret, tokens. */
export function maskText(text: string): string {
  return maskCommands(maskShapes(text));
}

/** Names are bounded: a long value without spaces would take seconds. */
function maskShapes(text: string): string {
  const hidden = shapes
    .redactString(text)
    .replaceAll(REDACTED, HIDDEN)
    .replace(HOOK_HOST, `$1${HIDDEN}`)
    .replace(HOOK_PATH, (all, url?: string) => (url ? `${url}${HIDDEN}` : all))
    .replace(BOT_PATH, `$1${HIDDEN}`)
    .replace(HASH, HIDDEN)
    .replace(JSON_PAIR, (all, quote: string, name: string, colon: string) =>
      secretName(name) ? `${quote}${name}${quote}${colon}${quote}${HIDDEN}${quote}` : all,
    )
    .replace(HEADER, (all, spaced?: string, gap?: string, glued?: string) => {
      const name = spaced ?? glued ?? '';
      return secretName(name) && !NOT_HEADER.test(name) ? `${name}${gap ?? ':'}${HIDDEN}` : all;
    })
    .replace(/([?&](?:sig|hmac|code)=)[^\s&#"']+/gi, `$1${HIDDEN}`)
    .replace(MORE_SHAPES, HIDDEN)
    .replace(/([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#@]*(?:@[^\s/?#@]*)*@/gi, `$1${HIDDEN}@`)
    .replace(/(authorization:\s*(?:\w+\s+)?)[^\s"']+/gi, `$1${HIDDEN}`);
  return maskPairs(hidden).replace(
    /(--?([A-Za-z][\w-]{0,100})\s+)(?!-)("[^"]*"|'[^']*'|\S+)/g,
    (all, flag: string, name: string, value: string) => {
      const hidden = secretName(name) ? HIDDEN : maskHook(name, value);
      return hidden === null ? all : `${flag}${hidden}`;
    },
  );
}

/** Programs whose short flags carry a password: glued to the flag, in the next word, or after `user:`. */
const TOOLS: { program: RegExp; glued?: RegExp; next?: RegExp; user?: RegExp }[] = [
  // `-p secret` would be the name of a database.
  { program: /^(?:mysql|mariadb)/, glued: /^-p(?=.)/ },
  { program: /^mongo/, next: /^-p$/ },
  { program: /^sshpass$/, glued: /^-p(?=.)/, next: /^-p$/ },
  { program: /^redis-cli$/, glued: /^-a(?=.)/, next: /^-a$/ },
  { program: /^curl$/, user: /^(?:-[a-zA-Z]*[uU]|--(?:proxy-)?user)$/ },
];
const CURL_GLUED = /^((?:-[uU]|--(?:proxy-)?user=)["']?[^:"']*):.+?(["']?)$/;
const ANY_TOOL = /mysql|mariadb|mongo|sshpass|redis-cli|curl/;

/** The words of a command line with the passwords in short flags hidden; `before`: the words in front of them. */
function maskFlags(words: readonly string[], before: readonly string[] = []): string[] {
  let tool: (typeof TOOLS)[number] | undefined;
  let last = '';
  const read = (word: string): string => {
    const flag = last;
    last = word;
    const bare = word.replace(/^["'(]+|["')]+$/g, '');
    const program = TOOLS.find((t) => t.program.test(bare.slice(bare.lastIndexOf('/') + 1)));
    // The value of a flag is not a program: `-u mysql`.
    if (program && !flag.startsWith('-')) tool = program;
    if (/^(?:\|\|?|&&?|;)$/.test(word)) tool = undefined;
    if (!tool) return word;
    if (tool.next?.test(flag)) {
      // `sshpass -p secret ssh -p 22`: the next command's flags are its own.
      tool = undefined;
      return HIDDEN;
    }
    if (tool.user?.test(flag)) return word.replace(/^(["']?[^:"']*):.+?(["']?)$/, `$1:${HIDDEN}$2`);
    if (tool.user && CURL_GLUED.test(word)) return word.replace(CURL_GLUED, `$1:${HIDDEN}$2`);
    const glued = tool.glued?.exec(word)?.[0];
    return glued ? `${glued}${HIDDEN}` : word;
  };
  before.forEach(read);
  return words.map((word) => {
    const masked = read(word);
    // `;` may end a word: the next one starts another command.
    if (word.endsWith(';')) tool = undefined;
    return masked;
  });
}

/** {@link maskFlags} over the commands in a text, also ones quoted as a whole (`sh -c '…'`). */
function maskCommands(text: string): string {
  if (!ANY_TOOL.test(text)) return text;
  const parts = text.split(/((?:"[^"]*"|'[^']*'|[^\s"']|["'])+)/);
  const words = parts.filter((_, i) => i % 2 === 1);
  const masked = maskFlags(words).map((word, i) => {
    const whole = /^(["'])(.*\s.*)\1$/s.exec(word);
    return whole && word === words[i] ? `${whole[1]}${maskCommands(whole[2]!)}${whole[1]}` : word;
  });
  return parts.map((part, i) => (i % 2 === 1 ? masked[(i - 1) / 2]! : part)).join('');
}

/** `user:hash` pairs of a proxy's basic or digest auth. */
const USERS = /(?:basic|digest)auth\.users$/i;
const maskUsers = (value: string) => value.replace(/([^\s,:]+):[^\s,]+/g, `$1:${HIDDEN}`);

/** A long run of mixed letters and digits: a key by its looks. */
const RANDOM = /^(?=.*\d)(?=.*[A-Za-z])[\w+/=-]{32,}$/;

/** One `NAME=value` of the environment. */
export function maskEnv(entry: string): string {
  const at = entry.indexOf('=');
  if (at < 0) return entry;
  const name = entry.slice(0, at);
  const value = entry.slice(at + 1);
  if (!value) return entry;
  const hook = maskHook(name, value);
  if (hook !== null) return `${name}=${hook}`;
  const path = value.startsWith('/');
  return secretName(name) || (!path && RANDOM.test(value)) ? `${name}=${HIDDEN}` : `${name}=${maskText(value)}`;
}

/** The words of a command: also the value in the word after `--password`. `before`: its program, when kept apart. */
export function maskArgs(args: readonly string[], before: readonly string[] = []): string[] {
  const flags = maskFlags(args, before);
  return args.map((a, i) => {
    if (flags[i] !== a) return flags[i]!;
    const flag = /^--?([A-Za-z][\w-]*)$/.exec(args[i - 1] ?? '')?.[1];
    if (!flag || a.startsWith('-')) return maskText(a);
    return secretName(flag) ? HIDDEN : (maskHook(flag, a) ?? maskText(a));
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
  const d = data as Json;
  // Docker keeps the program and its arguments apart.
  const program: Record<string, string[]> = { Args: [str(d.Path)], Cmd: strings(d.Entrypoint) };
  return Object.fromEntries(
    Object.entries(d).map(([k, v]) => {
      if (typeof v === 'string' && v && secretName(k)) return [k, HIDDEN];
      if (typeof v === 'string' && USERS.test(k)) return [k, maskUsers(v)];
      const hook = typeof v === 'string' ? maskHook(k, v) : null;
      if (hook !== null) return [k, hook];
      if (program[k] && Array.isArray(v) && v.every((e) => typeof e === 'string')) return [k, maskArgs(v, program[k])];
      return [k, maskInspect(v, k)];
    }),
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
