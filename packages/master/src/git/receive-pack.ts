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
 *   the file's path in the pushed trees; a value on a line with an allow marker is a known fake and passes, as in the
 *   merge and mirror scans ({@link hasAllowMarker}, VM-2316).
 * - no Git LFS pointer whose contents the repo's LFS server lacks (VM-2888: {@link pushedLfsPointers}, asked by the proxy).
 * Rejections answer in git's own `report-status` format (side-band when the client asked for it), so `git push` prints
 * the reason per ref.
 */
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createInflate, gunzipSync, inflateSync } from 'node:zlib';
import { lfsPointer, type LfsPointer } from './lfs-upstream.js';
import { hasAllowMarker, SCAN_ALLOW_MARKERS } from './mirror-scan.js';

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

/** An object of a pack: commits, trees and tags with their data; a blob only as what the checks need of it. */
export type PackObject =
  | { type: 'commit' | 'tree' | 'tag'; data: Buffer }
  | {
      type: 'blob';
      size: number;
      /** The rule of {@link SECRET_RULES} its content matches (not looked for in a blob over the limit). */
      secret?: string;
      /** The Git LFS pointer it consists of (VM-2888). */
      lfs?: LfsPointer;
    };

export interface ParsedPack {
  objects: Map<string, PackObject>;
  /** The bases (sha or pack offset) of deltas that do not resolve within the pack: a thin pack. */
  thin: string[];
  /** Blobs over the limit whose sha is not known: their size and the blob they are stored as a change to. */
  oversized: { size: number; base: string }[];
}

export interface PackLimits {
  /** A larger blob is never held in memory: it is only hashed, for its name. */
  maxBlobBytes: number;
  /** The most the pack and what is kept of it while it is read may take together (`git.push_max_mb`). */
  maxBytes?: number;
}

const MiB = 1 << 20;
/** `git.push_max_mb`'s default, for callers that name no limit. */
const DEFAULT_MAX_BYTES = 200 * MiB;
/** Commits, trees and delta bases may take this much even when the pack itself is close to its limit. */
const MIN_KEPT_BYTES = 32 * MiB;
/** The most one push may unpack to in total: bounds the time a check takes. */
export const MAX_UNPACKED_BYTES = 8192 * MiB;
/** The check lets other work of the master run after about this many unpacked bytes. */
const YIELD_BYTES = 8 * MiB;
/** Deltas above this are skipped over as a stream while the pack is indexed. */
const DELTA_STREAM_BYTES = MiB;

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

/** The size of a delta's result, from the delta's first bytes. */
const deltaResultSize = (head: Buffer) => varint(head, varint(head, 0)[1])[0];

/** The result of a git delta on its base, piece by piece (slices of the two); throws unless it has its stated size. */
function* deltaPieces(delta: Buffer, base: Buffer): Generator<Buffer> {
  const [baseSize, afterBase] = varint(delta, 0);
  const [size, afterSize] = varint(delta, afterBase);
  let pos = afterSize;
  if (base.length !== baseSize) throw new Error('delta base size mismatch');
  let left = size;
  while (pos < delta.length) {
    const op = delta[pos++]!;
    let piece: Buffer;
    let len = 0;
    if (op & 0x80) {
      let off = 0;
      for (let i = 0; i < 4; i++) if (op & (1 << i)) off |= delta[pos++]! << (8 * i);
      for (let i = 0; i < 3; i++) if (op & (1 << (4 + i))) len |= delta[pos++]! << (8 * i);
      off >>>= 0;
      if (len === 0) len = 0x10000;
      piece = base.subarray(off, off + len);
    } else if (op > 0) {
      len = op;
      piece = delta.subarray(pos, pos + len);
      pos += len;
    } else {
      throw new Error('invalid delta opcode');
    }
    left -= len;
    if (piece.length !== len || left < 0) throw new Error('delta out of range');
    yield piece;
  }
  if (left !== 0) throw new Error('delta result size mismatch');
}

const objectHash = (type: string, size: number) => createHash('sha1').update(`${type} ${size}\0`);
const objectSha = (type: string, data: Buffer) => objectHash(type, data.length).update(data).digest('hex');

/** Inflates the object data at `pos` whole, holding no more than its stated `size`; `used` = its bytes in the pack. */
function inflateAt(pack: Buffer, pos: number, size: number): { data: Buffer; used: number } {
  const { buffer, engine } = inflateSync(pack.subarray(pos), {
    info: true,
    maxOutputLength: Math.max(1, size),
    // One output buffer of the right size: no second copy, and small objects do not pin a default 16 KiB chunk.
    chunkSize: Math.max(64, size + 1),
  }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
  if (buffer.length !== size) throw new Error('object size mismatch');
  return { data: buffer, used: engine.bytesWritten };
}

/** Inflates the object data at `pos` piece by piece into `sink`, keeping none of it; returns its bytes in the pack. */
async function streamAt(pack: Buffer, pos: number, size: number, sink: (piece: Buffer) => void): Promise<number> {
  const inflate = createInflate({ chunkSize: 64 << 10 });
  const source = Readable.from(
    (function* () {
      for (let p = pos; p < pack.length; p += 64 << 10) yield pack.subarray(p, p + (64 << 10));
    })(),
  );
  let left = size;
  try {
    for await (const piece of source.pipe(inflate) as AsyncIterable<Buffer>) {
      left -= piece.length;
      if (left < 0) break;
      sink(piece);
    }
  } finally {
    source.destroy();
    inflate.destroy();
  }
  if (left !== 0) throw new Error('object size mismatch');
  return inflate.bytesWritten;
}

/** Where an object's data stands in the pack and its inflated size (of the delta itself for a delta). */
interface PackEntry {
  offset: number;
  dataPos: number;
  size: number;
}
interface DeltaEntry extends PackEntry {
  base: string;
  resultSize: number;
}

let reading: Promise<unknown> = Promise.resolve();

/**
 * Reads every object of a pack (v2/v3), resolving deltas against objects in the same pack. Commits, trees and tags are
 * kept; a blob is unpacked, hashed, scanned and dropped, one at a time, and one over `maxBlobBytes` is never held at
 * all. Throws on a malformed pack and on one that needs more memory or work than allowed. One pack at a time is read,
 * so pushes at the same moment do not add up.
 */
export function parsePack(pack: Buffer, limits: PackLimits): Promise<ParsedPack> {
  const result = reading.then(() => readPack(pack, limits));
  reading = result.catch(() => undefined);
  return result;
}

async function readPack(pack: Buffer, limits: PackLimits): Promise<ParsedPack> {
  if (pack.subarray(0, 4).toString('latin1') !== 'PACK') throw new Error('not a pack');
  const version = pack.readUInt32BE(4);
  if (version !== 2 && version !== 3) throw new Error(`unsupported pack version ${version}`);
  const count = pack.readUInt32BE(8);
  const { maxBlobBytes } = limits;
  const maxKept = Math.max((limits.maxBytes ?? DEFAULT_MAX_BYTES) - pack.length, maxBlobBytes, MIN_KEPT_BYTES);
  const objects = new Map<string, PackObject>();
  const oversized: ParsedPack['oversized'] = [];

  let kept = 0;
  const keep = (bytes: number) => {
    kept += bytes;
    if (kept > maxKept) throw new Error(`it needs more than ${sizeText(maxKept)} unpacked; push smaller steps`);
  };
  let unpacked = 0;
  let sinceYield = 0;
  const work = async (bytes: number, what: ObjType | 'delta') => {
    unpacked += bytes;
    if (unpacked > MAX_UNPACKED_BYTES) {
      throw new Error(
        what === 'blob' && bytes > maxBlobBytes
          ? `it holds a file of ${sizeText(bytes)}, over the blob limit of ${sizeText(maxBlobBytes)} (git.push_max_blob_mb)`
          : `it unpacks to more than ${sizeText(MAX_UNPACKED_BYTES)}; push smaller steps`,
      );
    }
    sinceYield += bytes + 4096; // many tiny objects take time too
    if (sinceYield < YIELD_BYTES) return;
    sinceYield = 0;
    await new Promise((r) => setImmediate(r));
  };
  /** Records an unpacked object (a blob without its data). */
  const add = (type: ObjType, data: Buffer): string => {
    const sha = objectSha(type, data);
    if (type !== 'blob') objects.set(sha, { type, data });
    else if (!objects.has(sha)) {
      const secret = findSecret(data);
      const lfs = lfsPointer(data);
      objects.set(sha, { type, size: data.length, ...(secret ? { secret } : {}), ...(lfs ? { lfs } : {}) });
    }
    return sha;
  };

  // First pass: every whole object, and where the deltas stand.
  const roots: (PackEntry & { type: ObjType; sha: string })[] = [];
  const deltas = new Map<string, DeltaEntry[]>(); // by base: a sha, or `offset <n>`
  let pos = 12;
  for (let i = 0; i < count; i++) {
    const offset = pos;
    let byte = pack[pos++]!;
    const kind = (byte >> 4) & 7;
    let size = byte & 15;
    for (let unit = 16; byte & 0x80; unit *= 128) {
      byte = pack[pos++]!;
      size += (byte & 0x7f) * unit;
    }
    let base: string | undefined;
    if (kind === 6) {
      byte = pack[pos++]!;
      let off = byte & 0x7f;
      while (byte & 0x80) {
        byte = pack[pos++]!;
        off = (off + 1) * 128 + (byte & 0x7f);
      }
      base = `offset ${offset - off}`;
    } else if (kind === 7) {
      base = pack.subarray(pos, pos + 20).toString('hex');
      pos += 20;
    } else if (kind < 1 || kind > 4) {
      throw new Error(`unknown pack object type ${kind}`);
    }
    const at = { offset, dataPos: pos, size };
    if (base !== undefined) {
      await work(size, 'delta');
      let head: Buffer = Buffer.alloc(0);
      if (size > DELTA_STREAM_BYTES) {
        pos += await streamAt(pack, pos, size, (piece) => {
          if (head.length < 20) head = Buffer.concat([head, piece.subarray(0, 20)]);
        });
      } else {
        const { data, used } = inflateAt(pack, pos, size);
        head = data;
        pos += used;
      }
      const entry = { ...at, base, resultSize: deltaResultSize(head) };
      const same = deltas.get(base);
      if (same) same.push(entry);
      else deltas.set(base, [entry]);
      continue;
    }
    const type = TYPES[kind] as ObjType;
    await work(size, type);
    if (type === 'blob' && size > maxBlobBytes) {
      const hash = objectHash(type, size);
      pos += await streamAt(pack, pos, size, (piece) => void hash.update(piece));
      objects.set(hash.digest('hex'), { type, size });
      continue; // refused for its size: deltas on it stay unresolved
    }
    if (type !== 'blob') keep(size);
    const { data, used } = inflateAt(pack, pos, size);
    pos += used;
    roots.push({ ...at, type, sha: add(type, data) });
  }

  // Second pass: the deltas, depth first from their bases, so that only bases with deltas left to resolve are held.
  interface Base {
    type: ObjType;
    sha: string;
    data: Buffer;
    next: DeltaEntry[];
  }
  const take = (offset: number, sha: string): DeltaEntry[] => {
    const next: DeltaEntry[] = [];
    for (const key of [`offset ${offset}`, sha]) {
      for (const d of deltas.get(key) ?? []) next.push(d);
      deltas.delete(key);
    }
    return next;
  };
  /** Unpacks one delta; undefined for a blob over the limit, which nothing can be resolved against. */
  const resolve = async (d: DeltaEntry, base: Base): Promise<{ sha: string; data: Buffer } | undefined> => {
    const { type } = base;
    const over = type === 'blob' && d.resultSize > maxBlobBytes;
    if (d.size > (type === 'blob' ? maxBlobBytes : maxKept)) {
      // git stores no delta larger than its result; one too large to hold is not applied, its base tells the file.
      if (!over) throw new Error('delta larger than its object');
      oversized.push({ size: d.resultSize, base: base.sha });
      return undefined;
    }
    await work(d.resultSize, type);
    if (type !== 'blob') keep(d.resultSize);
    const delta = inflateAt(pack, d.dataPos, d.size).data;
    if (over) {
      const hash = objectHash(type, d.resultSize);
      let hashed = 0;
      for (const piece of deltaPieces(delta, base.data)) {
        hash.update(piece);
        hashed += piece.length;
        if (hashed < YIELD_BYTES) continue;
        hashed = 0;
        await new Promise((r) => setImmediate(r));
      }
      objects.set(hash.digest('hex'), { type: 'blob', size: d.resultSize });
      return undefined;
    }
    const data = Buffer.allocUnsafe(d.resultSize);
    let o = 0;
    for (const piece of deltaPieces(delta, base.data)) o += piece.copy(data, o);
    return { sha: add(type, data), data };
  };
  for (const root of roots) {
    const next = take(root.offset, root.sha);
    if (!next.length) continue;
    await work(root.size, root.type);
    const held = (b: Base) => (b.type === 'blob' ? b.data.length : 0); // the others are kept in `objects` anyway
    const known = objects.get(root.sha);
    const data = known && known.type !== 'blob' ? known.data : inflateAt(pack, root.dataPos, root.size).data;
    const stack: Base[] = [{ type: root.type, sha: root.sha, data, next }];
    keep(held(stack[0]!));
    while (stack.length) {
      const base = stack[stack.length - 1]!;
      const d = base.next.pop()!;
      if (!base.next.length) {
        stack.pop();
        kept -= held(base);
      }
      const done = await resolve(d, base);
      const more = done ? take(d.offset, done.sha) : [];
      if (!done || !more.length) continue;
      const child: Base = { type: base.type, ...done, next: more };
      keep(held(child));
      stack.push(child);
    }
  }
  return { objects, thin: [...deltas.values()].flat().map((d) => d.base), oversized };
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

/** The Git LFS pointers a push brings, with the path of each (VM-2888). */
export function pushedLfsPointers(objects: ReadonlyMap<string, PackObject>): (LfsPointer & { path: string })[] {
  const found = [...objects].flatMap(([sha, o]) => (o.type === 'blob' && o.lfs ? [{ sha, ...o.lfs }] : []));
  if (!found.length) return [];
  const paths = blobPaths(objects);
  return found.map(({ sha, oid, size }) => ({ oid, size, path: paths.get(sha) ?? `blob ${sha.slice(0, 12)}` }));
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

/** The first rule a value of the file matches on a line without an allow marker (a private key: its BEGIN line). */
function findSecret(data: Buffer): string | undefined {
  // Binary blobs (a NUL in the first 8 KiB) are not scanned, like git's own diff heuristic.
  if (data.subarray(0, 8192).includes(0)) return undefined;
  // The shapes are ASCII: latin1 finds the same as utf8 and takes one byte per byte whatever the content.
  const text = data.toString('latin1');
  return SECRET_RULES.find(({ pattern }) => {
    let lineEnd = -1; // of the last line looked at: it is read once, however many matches it holds
    for (const m of text.matchAll(new RegExp(pattern, 'g'))) {
      if (m.index < lineEnd) continue;
      const end = text.indexOf('\n', m.index);
      lineEnd = end < 0 ? text.length : end;
      if (!hasAllowMarker(text.slice(text.lastIndexOf('\n', m.index) + 1, lineEnd))) return true;
    }
    return false;
  })?.rule;
}

export interface PushRules extends PackLimits {
  /** The only branch the push may update (`vibem/run-<id>`, chats `vibem/chat-<id>`). */
  branch: string;
  /**
   * Also this one and `<salvage>-<8 hex>`: where the node saves a rewritten run branch (VM-2283, `salvageBranch`) and
   * commits made outside it (VM-2422, `strayBranch`); never for the agent.
   */
  salvage?: string;
  /**
   * Refs whose update the upstream confirmed as a fast-forward (VM-1999: the old commit is an ancestor of the pack's
   * boundary commits): the in-pack reach check is skipped for them, every other check still applies.
   */
  fastForward?: ReadonlySet<string>;
}

/** The parsed pack of a push (an empty one when it has none). */
export async function readRequestPack(req: ReceivePackRequest, limits: PackLimits): Promise<ParsedPack> {
  return req.pack ? parsePack(req.pack, limits) : { objects: new Map(), thin: [], oversized: [] };
}

/** What a refusal for a secret shape adds: the way out for a fake test value. */
const ALLOW_HINT = `. A fake test value passes with a comment "${SCAN_ALLOW_MARKERS[0]} (fake)" on its line, in every pushed commit that has it (amend or squash the commits)`;

/** The refusal of a push that does not show the old commit under the new one. */
export const NON_FAST_FORWARD =
  'non-fast-forward: force pushes are not allowed; merge the remote branch instead of rewriting it';

/**
 * Why each command is refused (empty = the push may go upstream). `read` gives the request's parsed pack, for a caller
 * that needs it too; it is called only when the refs themselves are allowed. Rejects when the pack cannot be read.
 */
export async function checkPush(
  req: ReceivePackRequest,
  rules: PushRules,
  read: () => Promise<ParsedPack> = () => readRequestPack(req, rules),
): Promise<Map<string, string>> {
  const refused = new Map<string, string>();
  const own = `refs/heads/${rules.branch}`;
  const aside = (ref: string) => {
    const salvage = `refs/heads/${rules.salvage}`;
    return !!rules.salvage && ref.startsWith(salvage) && /^(-[0-9a-f]{8})?$/.test(ref.slice(salvage.length));
  };
  for (const c of req.commands) {
    if (c.ref === own || aside(c.ref)) continue;
    refused.set(
      c.ref,
      c.ref.startsWith('refs/tags/')
        ? `tags are not pushed by runs; only ${own} (your run branch)`
        : `only ${own} (your run branch) can be pushed; ${c.ref.replace(/^refs\/heads\//, '')} changes only through the platform merge`,
    );
  }
  if (refused.size) return refused;
  let parsed: ParsedPack | undefined;
  const pack = async () => (parsed ??= await read());
  for (const c of req.commands) {
    if (c.new === ZERO_SHA) {
      refused.set(c.ref, 'deleting your run branch is not allowed (the platform deletes it after the merge)');
    } else if (
      c.old !== ZERO_SHA &&
      c.old !== c.new &&
      !rules.fastForward?.has(c.ref) &&
      !reaches((await pack()).objects, c.new, c.old)
    ) {
      refused.set(c.ref, NON_FAST_FORWARD);
    }
  }
  if (refused.size || !req.pack) return refused;
  const { objects, thin, oversized } = await pack();
  const paths = blobPaths(objects);
  const problems: string[] = [];
  let secrets = false;
  // A thin delta (its base is an object the upstream has) cannot be judged: its result is only known from the base,
  // so a secret whose distinctive part is copied from the base would pass (VM-1271). The proxy advertises `no-thin`
  // ({@link withNoThin}), so git sends full objects; a pack that still holds thin deltas is refused for them. With a blob
  // over the limit, deltas on that blob are unresolved too: the push is then refused for the blob, by name.
  const over = (obj: PackObject) => obj.type === 'blob' && obj.size > rules.maxBlobBytes;
  if (thin.length && !oversized.length && ![...objects.values()].some(over)) {
    const reason = `refused by the push checks: the pack has ${thin.length} thin ${thin.length === 1 ? 'delta' : 'deltas'} (objects sent as changes to objects of the remote), which cannot be checked for secrets; push without thin packs (git push --no-thin)`;
    for (const c of req.commands) refused.set(c.ref, reason);
    return refused;
  }
  // The path from the pushed trees (a full pack has every new tree), else how to find it.
  const nameOf = (sha: string) =>
    paths.get(sha) ?? `blob ${sha.slice(0, 12)} (git log --all --find-object=${sha.slice(0, 12)} names its file)`;
  const tooBig = (name: string, size: number) =>
    `${name}: ${sizeText(size)} is over the blob limit of ${sizeText(rules.maxBlobBytes)} (git.push_max_blob_mb)`;
  for (const [sha, obj] of objects) {
    if (obj.type !== 'blob') continue;
    if (over(obj)) problems.push(tooBig(nameOf(sha), obj.size));
    else if (obj.secret) {
      problems.push(`${nameOf(sha)}: looks like a secret (rule ${obj.secret})`);
      secrets = true;
    }
  }
  for (const { size, base } of oversized) problems.push(tooBig(`another version of ${nameOf(base)}`, size));
  if (problems.length) {
    const reason = `refused by the push checks: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; … ${problems.length - 5} more` : ''}${secrets ? ALLOW_HINT : ''}`;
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
