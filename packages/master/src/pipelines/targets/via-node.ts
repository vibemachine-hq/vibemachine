/**
 * ssh and http steps `via_node` (SPEC §17.45.2, task VM-1151): for hosts only a node reaches, the connection starts in
 * a run-image container on that node (the node target's `script.run` without a checkout: `scratch`), with the same
 * rules as from the master:
 *
 * - **ssh**: the key scans that pin or check the host key run on the node too (`nodeKeyScan`, one `ssh-keyscan` of one
 *   key type per container, through the same `HostKeys` logic: pins on the pipeline, first-use pinning, "changed"
 *   before any login, "could not check" when sshd stayed silent). The login trusts only the pinned key
 *   (`StrictHostKeyChecking=yes`, a known_hosts file of one line); a connection sshd closed before login is retried
 *   after 16 s and 32 s. The private key, the password, the known_hosts line and the remote script (with the step's
 *   env in its `export` preamble) reach the container as session env (node-delivered like secrets, never in a message
 *   or the container config), are written to a private dir and unset before `ssh` starts. The remote side runs
 *   `sh -c 'eval "$(cat)"'` with the script on stdin; its outputs come back after its marker and are appended to the
 *   container's `$VIBEM_OUTPUT`.
 * - **http**: the master fills the placeholders and the secret headers as for its own request; the request (as JSON in
 *   session env) is sent by Node's `fetch` in the container: redirects not followed, the status and the first 4 KiB of
 *   the answer in the log, `status=<code>` as output, success when the status is expected.
 *
 * The container's output comes back when it ends (no live log). A project pipeline only: global pipelines have no
 * project to run a container for.
 */
import { randomBytes } from 'node:crypto';
import type { KeyScan } from '../../git/ssh.js';
import type { PipelineStepContext, PipelineStepResult } from '../targets.js';
import { penaltyHint, RETRY_DELAYS_MS } from './host-keys.js';
import type { NodeTarget } from './node.js';
import { outputEndMarker, parseOutputsText, shellQuote } from './shell.js';

export type NodeTransport = Pick<NodeTarget, 'runOnNode'>;

/** Memory of the connection's container (ssh/node fetch need little). */
export const VIA_NODE_MEMORY_MB = 256;

/** Env names of what reaches the container (unset before the connection starts). */
export const VIA_NODE_ENV = {
  sshKey: 'VIBEM_VIA_SSH_KEY',
  password: 'VIBEM_VIA_SSH_PASSWORD',
  knownHosts: 'VIBEM_VIA_SSH_KNOWN_HOSTS',
  script: 'VIBEM_VIA_SSH_SCRIPT',
  http: 'VIBEM_VIA_HTTP_REQUEST',
} as const;

/** The refusal of `via_node` where it cannot run (validate at save). */
export function viaNodeProblem(viaNode: string | undefined, projectId: string | null, node: unknown): string | null {
  if (!viaNode) return null;
  if (projectId === null) {
    return 'via_node: a global pipeline has no project to run the connection in; use a project pipeline';
  }
  if (!node) return 'via_node: this master has no node transport';
  return null;
}

/**
 * A private dir that allows executables (the askpass helper): /tmp is often mounted noexec, so HOME and the workspace
 * come first. Shell text that sets `$vibem_dd` and removes it on exit.
 */
export const PRIVATE_DIR = [
  "vibem_dd=''",
  'for vibem_base in "$HOME" "$PWD" "${TMPDIR:-/tmp}"; do',
  '  vibem_t="$(mktemp -d "$vibem_base/.vibem-via.XXXXXX" 2>/dev/null)" || continue',
  `  printf '#!/bin/sh\\nexit 0\\n' > "$vibem_t/x" && chmod 700 "$vibem_t" "$vibem_t/x"`,
  '  if "$vibem_t/x" 2>/dev/null; then vibem_dd="$vibem_t"; rm -f "$vibem_t/x"; break; fi',
  '  rm -rf "$vibem_t"',
  'done',
  '[ -n "$vibem_dd" ] || { echo "vibem: no writable directory that allows executables (HOME, the workspace, TMPDIR)" >&2; exit 1; }',
  'trap \'rm -rf "$vibem_dd"\' EXIT',
].join('\n');

/** Container shell text: `ssh-keyscan` of one key type; keys as outputs `key_<n>`, the last stderr line as `why`. */
export function keyScanScript(host: string, port: number, type: string): string {
  return [
    'vibem_k="$(mktemp -d)" || exit 1',
    'trap \'rm -rf "$vibem_k"\' EXIT',
    `ssh-keyscan -T 10 -p ${port} -t ${shellQuote(type)} -- ${shellQuote(host)} > "$vibem_k/out" 2> "$vibem_k/err"`,
    'vibem_n=0',
    'while read -r vibem_h vibem_t vibem_b; do',
    '  case "$vibem_h" in "#"*|"") continue ;; esac',
    '  vibem_n=$((vibem_n + 1))',
    '  printf \'key_%s=%s %s\\n\' "$vibem_n" "$vibem_t" "$vibem_b" >> "$VIBEM_OUTPUT"',
    'done < "$vibem_k/out"',
    `vibem_why="$(grep -v '^#' "$vibem_k/err" | grep . | tail -n 1)"`,
    '[ -z "$vibem_why" ] || printf \'why=%s\\n\' "$vibem_why" >> "$VIBEM_OUTPUT"',
    'exit 0',
  ].join('\n');
}

/** The keys of a `keyScanScript` run's outputs, or the error `sshKeyScan` would throw (same wording for `HostKeys`). */
export function keyScanResult(host: string, port: number, outputs: Record<string, string>): string[] {
  const keys = Object.entries(outputs)
    .filter(([k]) => /^key_\d+$/.test(k))
    .map(([, v]) => v.trim())
    .filter((l) => /^\S+ [A-Za-z0-9+/=]+$/.test(l));
  if (!keys.length) {
    const why = outputs.why?.trim();
    throw new Error(`ssh-keyscan ${host}:${port} found no host keys${why ? `: ${why}` : ''}`);
  }
  return [...new Set(keys)].sort();
}

/** Key exchanges from the node `viaNode` (one container each), for the step `ctx`. */
export function nodeKeyScan(node: NodeTransport, ctx: PipelineStepContext, viaNode: string): KeyScan {
  return async (host, port, types = 'ed25519') => {
    if (host.startsWith('-')) throw new Error(`invalid host ${host}`);
    const res = await node.runOnNode(
      { ...ctx, env: {} },
      { node: viaNode, memory_mb: VIA_NODE_MEMORY_MB },
      {
        what: 'ssh via_node',
        scratch: true,
        command: {
          script: keyScanScript(host, port, types),
          display: `ssh-keyscan -p ${port} -t ${types} ${host} (from node ${viaNode})`,
        },
      },
    );
    return keyScanResult(host, port, parseOutputsText(res.output ?? ''));
  };
}

export interface SshViaNodeSpec {
  host: string;
  port: number;
  user: string;
  /** `<host pattern> <type> <base64>`: the one known_hosts line. */
  knownHosts: string;
  /** The pinned key's type (`HostKeyAlgorithms`). */
  keyType: string;
  fingerprint: string;
  auth: 'key' | 'password';
  connectTimeoutS: number;
  /** Seconds before each retry of a connection sshd closed before login. */
  retryDelaysS: readonly number[];
  /** The marker the remote wrapper prints before its outputs. */
  marker: string;
}

const hostKeyAlgorithms = (type: string) => (type === 'ssh-rsa' ? 'rsa-sha2-512,rsa-sha2-256,ssh-rsa' : type);

/** `grep -E` form of `CLOSED_BEFORE_LOGIN` (host-keys.ts; sshd hung up before any login: another try is safe). */
export const CLOSED_GREP =
  'kex_exchange_identification|ssh_exchange_identification|banner exchange|broken pipe|Connection (closed|reset) by|maxstartups|penalty';

/** Container shell text that logs in from the node and runs the remote script; exit = the remote command's. */
export function sshViaNodeScript(s: SshViaNodeSpec): string {
  const E = VIA_NODE_ENV;
  const opts = [
    '-F /dev/null -T',
    `-p ${s.port}`,
    '-o StrictHostKeyChecking=yes',
    '-o UserKnownHostsFile="$vibem_dd/known_hosts"',
    '-o GlobalKnownHostsFile=/dev/null',
    '-o UpdateHostKeys=no',
    `-o HostKeyAlgorithms=${shellQuote(hostKeyAlgorithms(s.keyType))}`,
    `-o ConnectTimeout=${s.connectTimeoutS}`,
    '-o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o LogLevel=ERROR',
    s.auth === 'key'
      ? '-i "$vibem_dd/id" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes ' +
        '-o PasswordAuthentication=no -o KbdInteractiveAuthentication=no'
      : '-o PubkeyAuthentication=no -o IdentityAgent=none ' +
        '-o PreferredAuthentications=password,keyboard-interactive -o NumberOfPasswordPrompts=1',
  ].join(' ');
  const remote = shellQuote(`sh -c ${shellQuote('eval "$(cat)"')}`);
  const changed =
    `vibem: host key of ${s.host} changed (pinned ${s.fingerprint}): Host key verification failed; not logged in. ` +
    'If the host was really reinstalled, check the new key out of band and set host_key on the step';
  const hint = penaltyHint(s.host);
  return [
    PRIVATE_DIR,
    'command -v ssh >/dev/null || { echo "vibem: no ssh client in the step container" >&2; exit 1; }',
    s.auth === 'key'
      ? `(umask 077; printf '%s\\n' "$${E.sshKey}" > "$vibem_dd/id")`
      : [
          `(umask 077; printf '%s' "$${E.password}" > "$vibem_dd/password")`,
          `printf '#!/bin/sh\\ncat "%s"\\n' "$vibem_dd/password" > "$vibem_dd/askpass"`,
          'chmod 700 "$vibem_dd/askpass"',
          'SSH_ASKPASS="$vibem_dd/askpass"; SSH_ASKPASS_REQUIRE=force; DISPLAY=none',
          'export SSH_ASKPASS SSH_ASKPASS_REQUIRE DISPLAY',
        ].join('\n'),
    `printf '%s\\n' "$${E.knownHosts}" > "$vibem_dd/known_hosts"`,
    `(umask 077; printf '%s' "$${E.script}" > "$vibem_dd/script")`,
    `unset ${Object.values(E).join(' ')}`,
    `echo ${shellQuote(`vibem: ${s.user}@${s.host}:${s.port} (host key ${s.fingerprint})`)}`,
    `for vibem_wait in 0 ${s.retryDelaysS.join(' ')}; do`,
    `  [ "$vibem_wait" = 0 ] || { echo ${shellQuote(`vibem: ${hint}; connecting again in `)}"$vibem_wait s"; sleep "$vibem_wait"; }`,
    '  rm -f "$vibem_dd/seen" "$vibem_dd/rc"',
    `  { ssh ${opts} -- ${shellQuote(`${s.user}@${s.host}`)} ${remote} < "$vibem_dd/script" 2> "$vibem_dd/err"; echo $? > "$vibem_dd/rc"; } |`,
    `    awk -v m=${shellQuote(s.marker)} -v e=${shellQuote(outputEndMarker(s.marker))} -v o="$VIBEM_OUTPUT" -v s="$vibem_dd/seen" ` +
      `'f == 1 { i = index($0, e); if (!i) { print >> o; next } if (i > 1) print substr($0, 1, i - 1) >> o; f = 2; next } f { print; next } { i = index($0, m); if (i) { if (i > 1) print substr($0, 1, i - 1); f = 1; printf "" > s; next } print; fflush() }'`,
    '  cat "$vibem_dd/err" >&2',
    '  vibem_rc="$(cat "$vibem_dd/rc" 2>/dev/null || echo 255)"',
    // The marker came: the remote command ran; its exit is the step's.
    '  [ -e "$vibem_dd/seen" ] && exit "$vibem_rc"',
    '  [ "$vibem_rc" = 255 ] || exit "$vibem_rc"',
    '  if grep -Eqi \'host key verification failed|identification has changed|no matching host key type\' "$vibem_dd/err"; then',
    `    echo ${shellQuote(changed)} >&2; exit 255`,
    '  fi',
    `  if grep -Eqi ${shellQuote(CLOSED_GREP)} "$vibem_dd/err" && ! grep -Eq 'Connection to [^ ]+ closed' "$vibem_dd/err"; then continue; fi`,
    `  echo ${shellQuote(`vibem: ssh to ${s.host} failed`)} >&2; exit 255`,
    'done',
    `echo ${shellQuote(`vibem: ssh to ${s.host} failed: ${hint}`)} >&2`,
    'exit 255',
  ].join('\n');
}

/** Retry waits in seconds (the master's own defaults are milliseconds). */
export const retryDelaysS = (ms: readonly number[] = RETRY_DELAYS_MS) =>
  ms.map((d) => Math.max(1, Math.round(d / 1000)));

export interface HttpViaNodeRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body: string | null;
  timeoutS: number;
  expected: number[];
  /** Bytes of the answer read: the logged head and the overlap the master needs to redact before it cuts (VM-1272). */
  max: number;
  /** A random line the answer is printed between, so the master finds it in the step's output (VM-1272). */
  marker: string;
}

/** Node program sent as the container's command: one request from the node, as the master's own (http.ts). */
export const HTTP_VIA_NODE_JS = `
const fs = require('node:fs');
const r = JSON.parse(process.env.${VIA_NODE_ENV.http});
delete process.env.${VIA_NODE_ENV.http};
(async () => {
  let res;
  try {
    res = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body === null ? undefined : r.body,
      redirect: 'manual', signal: AbortSignal.timeout(r.timeoutS * 1000) });
  } catch (e) {
    console.error(e && e.name === 'TimeoutError' ? 'vibem: no answer within ' + r.timeoutS + ' s'
      : 'vibem: the request failed: ' + ((e.cause && (e.cause.code || e.cause.message)) || e.message));
    process.exit(2);
  }
  const chunks = []; let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); size += value.byteLength; if (size > r.max) break; }
    } catch {} finally { await reader.cancel().catch(() => {}); }
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks).subarray(0, r.max));
  const ok = r.expected.includes(res.status);
  const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
  process.stdout.write('HTTP ' + res.status + (res.statusText ? ' ' + res.statusText : '') +
    (location ? ' (redirect to ' + location + ' not followed)' : '') + (ok ? '' : ' — expected ' + r.expected.join(' or ')) + '\\n');
  if (text) process.stdout.write(r.marker + '\\n' + text + '\\n' + r.marker + '\\n');
  fs.appendFileSync(process.env.VIBEM_OUTPUT, 'status=' + res.status + '\\n');
  process.exit(ok ? 0 : 1);
})();
`;

/**
 * A log that passes everything through except the answer between `marker` lines, which goes out as `head(answer)`
 * once complete (redacted, then cut: VM-1272). `end` writes out what is still held.
 */
export function answerLog(
  log: (chunk: string) => void,
  marker: string,
  head: (raw: string) => string,
): { write(chunk: string): void; end(): void } {
  let state: 'before' | 'answer' | 'after' = 'before';
  let buf = '';
  const open = `${marker}\n`;
  const close = `\n${marker}\n`;
  const step = () => {
    if (state === 'before') {
      const i = buf.indexOf(open);
      if (i < 0) {
        const keep = Math.min(buf.length, open.length - 1);
        if (buf.length > keep) log(buf.slice(0, buf.length - keep));
        buf = buf.slice(buf.length - keep);
        return;
      }
      if (i > 0) log(buf.slice(0, i));
      buf = buf.slice(i + open.length);
      state = 'answer';
    }
    if (state === 'answer') {
      const j = buf.indexOf(close);
      if (j < 0) return;
      log(head(buf.slice(0, j)));
      buf = buf.slice(j + close.length);
      state = 'after';
    }
    if (buf) log(buf);
    buf = '';
  };
  return {
    write(chunk) {
      buf += chunk;
      step();
    },
    end() {
      if (buf) log(state === 'answer' ? head(buf) : buf);
      buf = '';
    },
  };
}

/** One http request from the node `viaNode`; `head` makes the log text of the answer (redact, then cut). */
export async function httpViaNode(
  node: NodeTransport,
  ctx: PipelineStepContext,
  viaNode: string,
  req: Omit<HttpViaNodeRequest, 'marker'>,
  display: string,
  head: (raw: string) => string,
): Promise<PipelineStepResult> {
  const minutes = Math.max(1, Math.ceil((req.timeoutS + 30) / 60));
  const marker = `vibem-answer-${randomBytes(12).toString('hex')}`;
  const out = answerLog((chunk) => ctx.log(chunk), marker, head);
  try {
    return await httpOnNode(
      node,
      { ...ctx, log: (chunk) => out.write(chunk) },
      viaNode,
      { ...req, marker },
      display,
      minutes,
    );
  } finally {
    out.end();
  }
}

function httpOnNode(
  node: NodeTransport,
  ctx: PipelineStepContext,
  viaNode: string,
  req: HttpViaNodeRequest,
  display: string,
  minutes: number,
): Promise<PipelineStepResult> {
  return node.runOnNode(
    { ...ctx, env: { [VIA_NODE_ENV.http]: JSON.stringify(req) }, step: { ...ctx.step, timeout_minutes: minutes } },
    { node: viaNode, memory_mb: VIA_NODE_MEMORY_MB },
    {
      what: 'http via_node',
      scratch: true,
      command: { script: `node -e ${shellQuote(HTTP_VIA_NODE_JS)}`, display: `${display} (from node ${viaNode})` },
    },
  );
}
