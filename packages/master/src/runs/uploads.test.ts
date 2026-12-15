// Task VM-2106: staged uploads (streamed to disk, limited, the uploader's own, expiring) and large attachments that
// stay on disk through validation (streamed UTF-8 check and redaction) and go to the node by reference.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, Redactor, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { storeAttachments, validateAttachments, type AttachmentSources } from './attachments.js';
import { UploadStore } from './uploads.js';

const MB = 1024 * 1024;
const NOW = new Date('2026-12-15T12:00:00Z');
const redactor = new Redactor();
const redact = (t: string) => redactor.redactString(t);
const limits = { ...DEFAULT_CONFIG.attachments, file_max_mb: 100, total_max_mb: 200, file_types: ['*/*'] };
const SECRET = 'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123'; // secret-scan: allow (fake)

async function* parts(buf: Buffer, size = 64 * 1024): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < buf.length; at += size) yield buf.subarray(at, at + size);
}

let dir: string;
let now: number;
let store: UploadStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-uploads-'));
  now = NOW.getTime();
  store = new UploadStore({ dir: join(dir, 'uploads'), now: () => now, ttlMs: 60_000 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (data: Buffer, opts: { name?: string; actor?: string; maxBytes?: number; length?: number } = {}) =>
  store.put({
    name: opts.name ?? 'big.log',
    mime: 'text/plain',
    data: parts(data),
    maxBytes: opts.maxBytes ?? 100 * MB,
    limitLabel: '100 MB (config attachments.file_max_mb)',
    actor: opts.actor ?? 'owner',
    ...(opts.length !== undefined ? { length: opts.length } : {}),
  });

const sources = (actor = 'owner'): AttachmentSources => ({
  upload: (id) => store.get(id, actor),
  tempPath: (s) => store.tempPath(s),
});

describe('UploadStore', () => {
  it('streams a file to disk and hands it only to its uploader until it expires', async () => {
    const up = await put(Buffer.from('hello\n'));
    expect(up).toMatchObject({ name: 'big.log', mime: 'text/plain', size: 6 });
    expect(readFileSync(store.get(up.id, 'owner').file, 'utf8')).toBe('hello\n');
    expect(() => store.get(up.id, 'controller:global')).toThrow(expect.objectContaining({ statusCode: 404 }));
    now += 60_001;
    expect(() => store.get(up.id, 'owner')).toThrow(/not found .*upload the file again/);
    await store.sweep();
    expect(readdirSync(join(dir, 'uploads'))).toEqual([]);
  });

  it('refuses past the limit (by Content-Length or while streaming) and keeps nothing', async () => {
    await expect(put(Buffer.alloc(10), { length: 11 * MB, maxBytes: 10 * MB })).rejects.toMatchObject({
      statusCode: 413,
      message: 'big.log is larger than 100 MB (config attachments.file_max_mb)',
    });
    await expect(put(Buffer.alloc(300 * 1024), { maxBytes: 200 * 1024 })).rejects.toMatchObject({ statusCode: 413 });
    await expect(put(Buffer.alloc(0))).rejects.toMatchObject({ statusCode: 400 });
    expect(readdirSync(join(dir, 'uploads'))).toEqual([]);
  });
});

describe('large attachments from uploads', () => {
  it('a 100 MB limit and a 200 MB message: sizes are checked before anything is read', async () => {
    const up = await put(Buffer.alloc(3 * MB, 0x61));
    const small = { ...limits, file_max_mb: 2, total_max_mb: 200 };
    await expect(
      validateAttachments([{ name: 'big.log', upload_id: up.id }], small, redact, NOW, sources()),
    ).rejects.toMatchObject({ statusCode: 413, message: expect.stringMatching(/file big.log is larger than 2 MB/) });
    const total = { ...limits, total_max_mb: 5 };
    await expect(
      validateAttachments(
        [
          { name: 'a.log', upload_id: up.id },
          { name: 'b.log', upload_id: up.id },
        ],
        total,
        redact,
        NOW,
        sources(),
      ),
    ).rejects.toThrow(/larger than 5 MB together/);
    // Another caller's upload id is unknown to it.
    await expect(
      validateAttachments([{ name: 'big.log', upload_id: up.id }], limits, redact, NOW, sources('run:x')),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('redacts a large text file in chunks into a copy; unchanged text and binary files stay as uploaded', async () => {
    // 3 MB of log lines with a secret near the end: redaction streams across the chunk boundaries.
    const line = 'INFO request handled in 12 ms\n';
    const log = Buffer.from(`${line.repeat(Math.ceil((3 * MB) / line.length))}${SECRET}\nend\n`);
    const withSecret = await put(log);
    const clean = await put(Buffer.from(line.repeat(100_000)));
    const bin = Buffer.alloc(2 * MB, 7);
    bin[10] = 0;
    const binary = await put(bin, { name: 'core.bin' });
    const [a, b, c] = await validateAttachments(
      [
        { name: 'app.log', mime: 'application/octet-stream', upload_id: withSecret.id },
        { name: 'clean.log', upload_id: clean.id },
        { name: 'core.bin', upload_id: binary.id },
      ],
      limits,
      redact,
      NOW,
      sources(),
    );
    expect(a).toMatchObject({ kind: 'file', mime: 'text/plain', redacted: true });
    expect(a!.bytes).toBeUndefined();
    const text = readFileSync(a!.file!, 'utf8');
    expect(text).not.toContain('ghp_abc');
    expect(text.endsWith('end\n')).toBe(true);
    expect(a!.size).toBe(Buffer.byteLength(text));
    expect(b).toMatchObject({ redacted: false, file: store.get(clean.id, 'owner').file, size: 100_000 * line.length });
    expect(c).toMatchObject({ redacted: false, mime: 'application/octet-stream', size: 2 * MB });
    expect(c!.file).toBe(store.get(binary.id, 'owner').file);
  });

  it('an uploaded image is read for the provider; a large file goes to the node by reference', async () => {
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(1000)]);
    const img = await put(png, { name: 'shot.png' });
    const file = await put(Buffer.alloc(3 * MB, 0x62), { name: 'data.csv' });
    const list = await validateAttachments(
      [
        { name: 'shot.png', upload_id: img.id },
        { name: 'data.csv', mime: 'text/csv', upload_id: file.id },
      ],
      limits,
      redact,
      NOW,
      sources(),
    );
    const stored: { name: string; bytes: number }[] = [];
    const prepared = await storeAttachments(
      { id: '01M8A0000000000000000000R1' } as Run,
      list,
      {
        put: async (_run, a) => {
          let n = 0;
          for await (const part of (await import('./attachments.js')).attachmentData(a)) n += part.length;
          stored.push({ name: a.name, bytes: n });
          return `01M8A00000000000000000000${stored.length}`;
        },
      },
      'owner',
    );
    expect(stored).toEqual([
      { name: '120000-shot.png', bytes: png.length },
      { name: '120000-data.csv', bytes: 3 * MB },
    ]);
    expect(prepared.node[0]).toMatchObject({ kind: 'image', data: png.toString('base64') });
    expect(prepared.node[1]).toEqual({
      path: 'attachments/2026-12-15/120000-data.csv',
      mime: 'text/csv',
      kind: 'file',
      size: 3 * MB,
      artifact_id: '01M8A000000000000000000002',
    });
    expect(prepared.refs[1]).toMatchObject({ size: 3 * MB, artifact_id: '01M8A000000000000000000002' });
    // Without a store a file the node must stream cannot go.
    await expect(storeAttachments({ id: 'r' } as Run, list.slice(1), undefined, 'owner')).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it('a held message re-attaches its stored file from the artifact store', async () => {
    const path = join(dir, 'stored.log');
    writeFileSync(path, 'line\n'.repeat(1000));
    const [a] = await validateAttachments(
      [{ name: 'stored.log', mime: 'text/plain', artifact_id: '01M8A0000000000000000000A1' }],
      limits,
      redact,
      NOW,
      {
        ...sources(),
        artifact: async () =>
          store.stage(
            (async function* () {
              yield readFileSync(path);
            })(),
          ),
      },
    );
    expect(a).toMatchObject({ kind: 'file', size: 5000, redacted: false });
    expect(readFileSync(a!.file!, 'utf8')).toBe('line\n'.repeat(1000));
  });
});
