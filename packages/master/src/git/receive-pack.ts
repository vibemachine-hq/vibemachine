/**
 * Server-side checks of an agent's push through the read proxy (task VM-806), in plain JS (no repository on the
 * master to run git in). A smart-HTTP `git-receive-pack` request is the ref update commands (pkt-lines: `<old> <new> <ref>`, the first
 * with the capabilities after a NUL), a flush, and a pack. The checks:
 * - only the run's own branch (`refs/heads/<session branch>`) may change: no other branch, `main` included, no tags;
 * - no deletion and no force: the new commit must reach the old one through the commits in the pack (a pack that does
 *   not show it, e.g. a rebased branch, is refused as non-fast-forward; the old value itself is checked by the
 *   upstream's receive-pack, which refuses stale ones). A fast-forward whose path runs through commits the upstream
 *   already has (the run fast-forwarded to `merge_to` after a per-task merge, VM-1999) leaves them out of the pack: the
 *   proxy then asks the upstream whether the old commit is an ancestor of the pack's {@link boundaryCommits} and passes
 *   the confirmed refs in {@link PushRules.fastForward};
 * - no blob over the size limit and no well-known secret shape (the token patterns of {@link SECRET_RULES}), named by
 *   the file's path in the pushed trees.
 * Rejections answer in git's own `report-status` format (side-band when the client asked for it), so `git push` prints
 * the reason per ref.
 */
import { createHash } from 'node:crypto';
import { gunzipSync, inflateSync } from 'node:zlib';

export const ZERO_SHA = '0000000000000000000000000000000000000000';

export interface RefCommand {
  old: string;
  new: string;
  ref: string;
}

export interface ReceivePackRequest {
  commands: RefCommand[];
  capabilities: string[];
  /** The pack (absent for deletions only). */
  pack: Buffer | undefined;
}

/** Parses the ref commands and finds the pack; throws on malformed input. */
export function parseReceivePack(body: Buffer): ReceivePackRequest {
  const commands: RefCommand[] = [];
  let capabilities: string[] = [];
  let pos = 0;
  let seenFlush = false;
  while (pos + 4 <= body.length) {
    const len = parseInt(body.subarray(pos, pos + 4).toString('latin1'), 16);
    if (Number.isNaN(len)) throw new Error('malformed pkt-line');
    if (len === 0) {
      pos += 4;
      // A push certificate or push options follow the first flush only when negotiated; the pack starts with PACK.
      seenFlush = true;
      if (body.subarray(pos, pos + 4).toString('latin1') === 'PACK' || pos >= body.length) break;
      continue;
    }
    if (len < 4 || pos + len > body.length) throw new Error('malformed pkt-line');
    let line = body.subarray(pos + 4, pos + len).toString('utf8');
    pos += len;
    if (seenFlush) continue; // push options
    const nul = line.indexOf('\0');
    if (nul >= 0) {
      capabilities = line
        .slice(nul + 1)
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      line = line.slice(0, nul);
    }
    const m = /^([0-9a-f]{40}) ([0-9a-f]{40}) (\S+)\s*$/.exec(line);
    if (!m) {
      if (/^(shallow|push-cert)/.test(line)) continue;
      throw new Error(`malformed ref command: ${line.slice(0, 80)}`);
    }
    commands.push({ old: m[1]!, new: m[2]!, ref: m[3]! });
  }
  const rest = body.subarray(pos);
  return { commands, capabilities, pack: rest.subarray(0, 4).toString('latin1') === 'PACK' ? rest : undefined };
}

const TYPES = ['', 'commit', 'tree', 'blob', 'tag'] as const;
type ObjType = 'commit' | 'tree' | 'blob' | 'tag';

export interface PackObject {
  type: ObjType;
  data: Buffer;
}

/** A delta whose base is not in the pack (a thin pack): only its result size and literal inserts are known. */
export interface ThinDelta {
  base: string;
  size: number;
  inserts: Buffer;
  /** The literal inserts one by one (a tree delta's new entries, `<mode> <name>\0<sha>`, travel in them). */
  chunks: Buffer[];
}

export interface ParsedPack {
  objects: Map<string, PackObject>;
  thin: ThinDelta[];
}

function varint(buf: Buffer, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  let byte: number;
  do {
    byte = buf[pos++]!;
    result += (byte & 0x7f) * 2 ** shift;
    shift += 7;
  } while (byte & 0x80);
  return [result, pos];
}

/** Applies a git delta to its base (or, without one, returns the result size and the literal inserts). */
function applyDelta(
  delta: Buffer,
  base: Buffer | undefined,
): { size: number; data?: Buffer; inserts: Buffer; chunks: Buffer[] } {
  const [baseSize, afterBase] = varint(delta, 0);
  const [size, afterSize] = varint(delta, afterBase);
  let pos = afterSize;
  if (base && base.length !== baseSize) throw new Error('delta base size mismatch');
  const out = base ? Buffer.alloc(size) : undefined;
  const inserts: Buffer[] = [];
  let o = 0;
  while (pos < delta.length) {
    const op = delta[pos++]!;
    if (op & 0x80) {
      let off = 0;
      let len = 0;
      for (let i = 0; i < 4; i++) if (op & (1 << i)) off |= delta[pos++]! << (8 * i);
      for (let i = 0; i < 3; i++) if (op & (1 << (4 + i))) len |= delta[pos++]! << (8 * i);
      off >>>= 0;
      if (len === 0) len = 0x10000;
      if (out && base) base.copy(out, o, off, off + len);
      o += len;
    } else if (op > 0) {
      const chunk = delta.subarray(pos, pos + op);
      if (out) chunk.copy(out, o);
      else inserts.push(chunk);
      o += op;
      pos += op;
    } else {
      throw new Error('invalid delta opcode');
    }
  }
  return { size, ...(out ? { data: out } : {}), inserts: Buffer.concat(inserts), chunks: inserts };
}

const objectSha = (type: string, data: Buffer) =>
  createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex');

/** Reads every object of a pack (v2/v3), resolving deltas against objects in the same pack. */
export function parsePack(pack: Buffer): ParsedPack {
  if (pack.subarray(0, 4).toString('latin1') !== 'PACK') throw new Error('not a pack');
  const version = pack.readUInt32BE(4);
  if (version !== 2 && version !== 3) throw new Error(`unsupported pack version ${version}`);
  const count = pack.readUInt32BE(8);
  let pos = 12;
  const byOffset = new Map<number, { type: ObjType; data: Buffer }>();
  const objects = new Map<string, PackObject>();
  const pending: { offset: number; base: { offset?: number; sha?: string }; delta: Buffer }[] = [];
  for (let i = 0; i < count; i++) {
    const start = pos;
    let byte = pack[pos++]!;
    const type = (byte >> 4) & 7;
    while (byte & 0x80) byte = pack[pos++]!;
    let base: { offset?: number; sha?: string } | undefined;
    if (type === 6) {
      byte = pack[pos++]!;
      let off = byte & 0x7f;
      while (byte & 0x80) {
        byte = pack[pos++]!;
        off = (off + 1) * 128 + (byte & 0x7f);
      }
      base = { offset: start - off };
    } else if (type === 7) {
      base = { sha: pack.subarray(pos, pos + 20).toString('hex') };
      pos += 20;
    } else if (type < 1 || type > 4) {
      throw new Error(`unknown pack object type ${type}`);
    }
    const { buffer, engine } = inflateSync(pack.subarray(pos), { info: true }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    pos += engine.bytesWritten;
    if (base) {
      pending.push({ offset: start, base, delta: buffer });
    } else {
      const t = TYPES[type] as ObjType;
      byOffset.set(start, { type: t, data: buffer });
      objects.set(objectSha(t, buffer), { type: t, data: buffer });
    }
  }
  // Deltas may chain (a delta on a delta): resolve until nothing moves.
  const thin: ThinDelta[] = [];
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i]!;
      const baseObj =
        p.base.offset !== undefined ? byOffset.get(p.base.offset) : p.base.sha ? objects.get(p.base.sha) : undefined;
      if (!baseObj) continue;
      const { data } = applyDelta(p.delta, baseObj.data);
      byOffset.set(p.offset, { type: baseObj.type, data: data! });
      objects.set(objectSha(baseObj.type, data!), { type: baseObj.type, data: data! });
      pending.splice(i, 1);
      progress = true;
    }
  }
  for (const p of pending) {
    const { size, inserts, chunks } = applyDelta(p.delta, undefined);
    thin.push({ base: p.base.sha ?? `offset ${p.base.offset}`, size, inserts, chunks });
  }
  return { objects, thin };
}

/** Parents of a commit object. */
function parents(data: Buffer): string[] {
  const head = data.subarray(0, Math.max(0, data.indexOf('\n\n'))).toString('latin1');
  return [...head.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => m[1]!);
}

/** Whether `to` is reachable from `from` through commits in the pack (or equal). */
export function reaches(objects: ReadonlyMap<string, PackObject>, from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const sha = stack.pop()!;
    if (sha === to) return true;
    if (seen.has(sha)) continue;
    seen.add(sha);
    const obj = objects.get(sha);
    if (obj?.type === 'commit') stack.push(...parents(obj.data));
  }
  return false;
}

/**
 * The commits the pushed history of `from` stands on outside the pack: parents of the pack's commits reachable from
 * `from` that the pack lacks (the client left them out because the upstream has them), or `from` itself when the pack
 * does not hold it (a push of a commit the upstream already has). Sorted, at most `max`.
 */
export function boundaryCommits(objects: ReadonlyMap<string, PackObject>, from: string, max = 32): string[] {
  const out = new Set<string>();
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length && out.size < max) {
    const sha = stack.pop()!;
    if (seen.has(sha)) continue;
    seen.add(sha);
    const obj = objects.get(sha);
    if (obj?.type === 'commit') stack.push(...parents(obj.data));
    else if (!obj) out.add(sha);
  }
  return [...out].sort();
}

/** Blob sha → path, from the trees in the pack (subtrees the pack lacks are unchanged and skipped). */
function blobPaths(objects: ReadonlyMap<string, PackObject>): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (tree: string, prefix: string, depth: number) => {
    const obj = objects.get(tree);
    if (obj?.type !== 'tree' || depth > 64) return;
    const d = obj.data;
    let pos = 0;
    while (pos < d.length) {
      const sp = d.indexOf(0x20, pos);
      const nul = d.indexOf(0, sp);
      if (sp < 0 || nul < 0) return;
      const mode = d.subarray(pos, sp).toString('latin1');
      const name = d.subarray(sp + 1, nul).toString('utf8');
      const sha = d.subarray(nul + 1, nul + 21).toString('hex');
      pos = nul + 21;
      if (mode === '40000') walk(sha, `${prefix}${name}/`, depth + 1);
      else if (!out.has(sha)) out.set(sha, `${prefix}${name}`);
    }
  };
  for (const obj of objects.values()) {
    if (obj.type !== 'commit') continue;
    const tree = /^tree ([0-9a-f]{40})$/m.exec(obj.data.subarray(0, 100).toString('latin1'))?.[1];
    if (tree) walk(tree, '', 0);
  }
  return out;
}

/** A size as people read it: bytes, KiB below 1 MiB, else MiB (a 4096-byte limit is not "0.0 MiB"). */
export function sizeText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KiB`;
  return `${(n / 1048576).toFixed(1)} MiB`;
}

/**
 * Secret shapes refused in agent pushes: the distinctive token shapes of the transcript redaction rules
 * (`@vibem/shared` redact.ts). The broad ones there (URL passwords, `*_TOKEN=` assignments, 40-hex next to `token`)
 * match ordinary code and test fixtures, so they stay redaction-only.
 */
export const SECRET_RULES: readonly { rule: string; pattern: RegExp }[] = [
  { rule: 'anthropic-api-key', pattern: /sk-ant-(?:api|admin|oat)[0-9]{2}-[A-Za-z0-9_-]{40,}/ },
  { rule: 'openai-api-key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}T3BlbkFJ[A-Za-z0-9_-]{20,}/ },
  { rule: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { rule: 'github-fine-grained-token', pattern: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/ },
  { rule: 'vibemachine-token', pattern: /\bvbm_[A-Za-z0-9_-]{32,}/ },
  {
    rule: 'private-key',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{64,}/,
  },
  { rule: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{16,}\.eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}/ },
  { rule: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
];

function findSecret(data: Buffer): string | undefined {
  // Binary blobs (a NUL in the first 8 KiB) are not scanned, like git's own diff heuristic.
  if (data.subarray(0, 8192).includes(0)) return undefined;
  const text = data.toString('utf8');
  return SECRET_RULES.find((r) => r.pattern.test(text))?.rule;
}

export interface PushRules {
  /** The only branch the push may update (`vibem/run-<id>`, chats `vibem/chat-<id>`). */
  branch: string;
  maxBlobBytes: number;
  /**
   * Refs whose update the upstream confirmed as a fast-forward (VM-1999: the old commit is an ancestor of the pack's
   * boundary commits): the in-pack reach check is skipped for them, every other check still applies.
   */
  fastForward?: ReadonlySet<string>;
}

/** The refusal of a push that does not show the old commit under the new one. */
export const NON_FAST_FORWARD =
  'non-fast-forward: force pushes are not allowed; merge the remote branch instead of rewriting it';

/** Why each command is refused (empty = the push may go upstream). */
export function checkPush(req: ReceivePackRequest, rules: PushRules): Map<string, string> {
  const refused = new Map<string, string>();
  const own = `refs/heads/${rules.branch}`;
  for (const c of req.commands) {
    if (c.ref === own) continue;
    refused.set(
      c.ref,
      c.ref.startsWith('refs/tags/')
        ? `tags are not pushed by runs; only ${own} (your run branch)`
        : `only ${own} (your run branch) can be pushed; ${c.ref.replace(/^refs\/heads\//, '')} changes only through the platform merge`,
    );
  }
  if (refused.size) return refused;
  let parsed: ParsedPack | undefined;
  const pack = () => {
    if (!parsed) parsed = req.pack ? parsePack(req.pack) : { objects: new Map(), thin: [] };
    return parsed;
  };
  for (const c of req.commands) {
    if (c.new === ZERO_SHA) {
      refused.set(c.ref, 'deleting your run branch is not allowed (the platform deletes it after the merge)');
    } else if (
      c.old !== ZERO_SHA &&
      c.old !== c.new &&
      !rules.fastForward?.has(c.ref) &&
      !reaches(pack().objects, c.new, c.old)
    ) {
      refused.set(c.ref, NON_FAST_FORWARD);
    }
  }
  if (refused.size || !req.pack) return refused;
  const { objects, thin } = pack();
  const paths = blobPaths(objects);
  const mb = sizeText;
  const problems: string[] = [];
  // A thin delta (its base is an object the upstream has) cannot be judged: its result is only known from the base,
  // so a secret whose distinctive part is copied from the base would pass (VM-1271). The proxy advertises `no-thin`
  // ({@link withNoThin}), so git sends full objects; a pack that still holds thin deltas is refused before any scan.
  if (thin.length) {
    const reason = `refused by the push checks: the pack has ${thin.length} thin ${thin.length === 1 ? 'delta' : 'deltas'} (objects sent as changes to objects of the remote), which cannot be checked for secrets; push without thin packs (git push --no-thin)`;
    for (const c of req.commands) refused.set(c.ref, reason);
    return refused;
  }
  for (const [sha, obj] of objects) {
    if (obj.type !== 'blob') continue;
    // The path from the pushed trees (a full pack has every new tree), else how to find it.
    const name =
      paths.get(sha) ?? `blob ${sha.slice(0, 12)} (git log --all --find-object=${sha.slice(0, 12)} names its file)`;
    if (obj.data.length > rules.maxBlobBytes) {
      problems.push(
        `${name}: ${mb(obj.data.length)} is over the blob limit of ${mb(rules.maxBlobBytes)} (git.push_max_blob_mb)`,
      );
      continue;
    }
    const secret = findSecret(obj.data);
    if (secret) problems.push(`${name}: looks like a secret (rule ${secret})`);
  }
  if (problems.length) {
    const reason = `refused by the push checks: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; … ${problems.length - 5} more` : ''}`;
    for (const c of req.commands) refused.set(c.ref, reason);
  }
  return refused;
}

/**
 * A `git-receive-pack` ref advertisement with `no-thin` among its capabilities (VM-1271): git then pushes full objects
 * instead of deltas on objects the remote has, so {@link checkPush} sees every pushed file whole. The capabilities
 * follow a NUL in the first ref line (after the `# service=` line and its flush in smart HTTP); an advertisement without
 * one (malformed, or nothing to rewrite) comes back as it is.
 */
export function withNoThin(advertisement: Buffer): Buffer {
  let pos = 0;
  while (pos + 4 <= advertisement.length) {
    const len = parseInt(advertisement.subarray(pos, pos + 4).toString('latin1'), 16);
    if (Number.isNaN(len) || (len > 0 && len < 4) || pos + len > advertisement.length) return advertisement;
    if (len === 0) {
      pos += 4;
      continue;
    }
    const line = advertisement.subarray(pos + 4, pos + len);
    if (/^(?:# service=|version \d)/.test(line.toString('latin1'))) {
      pos += len;
      continue;
    }
    const nul = line.indexOf(0);
    if (nul < 0) return advertisement;
    const text = line.subarray(nul + 1).toString('latin1');
    const nl = text.endsWith('\n') ? '\n' : '';
    const caps = text.slice(0, text.length - nl.length).trim();
    if (caps.split(/\s+/).includes('no-thin')) return advertisement;
    const rewritten = Buffer.concat([
      line.subarray(0, nul + 1),
      Buffer.from(`${caps ? `${caps} ` : ''}no-thin${nl}`, 'latin1'),
    ]);
    return Buffer.concat([advertisement.subarray(0, pos), pkt(rewritten), advertisement.subarray(pos + len)]);
  }
  return advertisement;
}

const pkt = (s: string | Buffer) => {
  const b = typeof s === 'string' ? Buffer.from(s) : s;
  return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, '0')), b]);
};

/**
 * A `report-status` answer refusing the push: `unpack ok`, then `ng <ref> <reason>` for every command (the refs the
 * checks passed say they went down with the others), in side-band 1 with the reasons also on band 2 (`remote: …`) when
 * the client asked for side-band.
 */
export function refusalResponse(req: ReceivePackRequest, refused: ReadonlyMap<string, string>): Buffer {
  const lines = [
    'unpack ok\n',
    ...req.commands.map(
      (c) =>
        `ng ${c.ref} ${(refused.get(c.ref) ?? 'refused with the other refs of this push').replace(/[\r\n]+/g, ' ')}\n`,
    ),
  ];
  const report = Buffer.concat([...lines.map(pkt), Buffer.from('0000')]);
  const sideband = req.capabilities.includes('side-band-64k') || req.capabilities.includes('side-band');
  if (!sideband) return report;
  const max = req.capabilities.includes('side-band-64k') ? 65515 : 995;
  const out: Buffer[] = [];
  for (const reason of new Set(refused.values()))
    out.push(pkt(Buffer.concat([Buffer.from([2]), Buffer.from(`vibem: ${reason}\n`)])));
  for (let i = 0; i < report.length; i += max) {
    out.push(pkt(Buffer.concat([Buffer.from([1]), report.subarray(i, i + max)])));
  }
  out.push(Buffer.from('0000'));
  return Buffer.concat(out);
}

/** What the upstream's receive-pack reported (VM-1996): `unpack` (`ok` or git's error) and each ref's result. */
export interface ReportStatus {
  unpack: string;
  refs: { ref: string; ok: boolean; reason?: string }[];
  /** A fatal error on side-band 3. */
  error?: string;
}

/** The pkt-line payloads of `buf` (flush/delim packets skipped); null when it is not a pkt-line stream. */
function pktPayloads(buf: Buffer): Buffer[] | null {
  const out: Buffer[] = [];
  let i = 0;
  while (i < buf.length) {
    if (i + 4 > buf.length) return null;
    const head = buf.subarray(i, i + 4).toString('latin1');
    if (!/^[0-9a-f]{4}$/i.test(head)) return null;
    const len = Number.parseInt(head, 16);
    if (len < 4) {
      i += 4;
      continue;
    }
    if (i + len > buf.length) return null;
    out.push(buf.subarray(i + 4, i + len));
    i += len;
  }
  return out;
}

/**
 * Parses a receive-pack answer's report-status (VM-1996): side-band demuxed when the push asked for it (band 1 = the
 * report, band 3 = a fatal error). Null when the answer holds no report (it cannot tell).
 */
export function parseReportStatus(answer: Buffer, sideband: boolean): ReportStatus | null {
  let report = answer;
  let error: string | undefined;
  if (sideband) {
    const packets = pktPayloads(answer);
    if (!packets) return null;
    const data: Buffer[] = [];
    for (const p of packets) {
      if (p[0] === 1) data.push(p.subarray(1));
      else if (p[0] === 3) error = `${error ?? ''}${p.subarray(1).toString('utf8')}`;
    }
    report = Buffer.concat(data);
  }
  const lines = pktPayloads(report);
  if (!lines) return error ? { unpack: 'unknown', refs: [], error: error.trim() } : null;
  let unpack: string | undefined;
  const refs: ReportStatus['refs'] = [];
  for (const raw of lines) {
    const line = raw.toString('utf8').replace(/\n$/, '');
    if (line.startsWith('unpack ')) unpack = line.slice(7);
    else if (line.startsWith('ok ')) refs.push({ ref: line.slice(3), ok: true });
    else if (line.startsWith('ng ')) {
      const rest = line.slice(3);
      const sp = rest.indexOf(' ');
      refs.push(sp < 0 ? { ref: rest, ok: false } : { ref: rest.slice(0, sp), ok: false, reason: rest.slice(sp + 1) });
    }
  }
  if (unpack === undefined) return error ? { unpack: 'unknown', refs, error: error.trim() } : null;
  return { unpack, refs, ...(error ? { error: error.trim() } : {}) };
}

/** Why a reported push did not land (VM-1996), or null when the upstream took every ref. */
export function reportRefusal(report: ReportStatus): string | null {
  const why: string[] = [];
  if (report.error) why.push(report.error);
  if (report.unpack !== 'ok') why.push(`unpack ${report.unpack}`);
  for (const r of report.refs) if (!r.ok) why.push(`${r.ref}: ${r.reason ?? 'refused'}`);
  return why.length ? `the upstream refused the push (${why.join('; ')})` : null;
}

/** The most of a push's answer kept to read its report-status (VM-1996): the report is small, progress may not be. */
const ANSWER_CAPTURE_MAX = 4 << 20;

/** Collects an answer's bytes up to {@link ANSWER_CAPTURE_MAX}; `answer` inflates a gzip one; null when over. */
export function answerCapture(): { add: (chunk: Buffer) => void; answer: (encoding?: string) => Buffer | null } {
  const parts: Buffer[] = [];
  let size = 0;
  return {
    add: (chunk) => {
      size += chunk.length;
      if (size <= ANSWER_CAPTURE_MAX) parts.push(chunk);
    },
    answer: (encoding) => {
      if (size > ANSWER_CAPTURE_MAX) return null;
      const raw = Buffer.concat(parts);
      try {
        return encoding === 'gzip' ? gunzipSync(raw, { maxOutputLength: ANSWER_CAPTURE_MAX }) : raw;
      } catch {
        return null;
      }
    },
  };
}
