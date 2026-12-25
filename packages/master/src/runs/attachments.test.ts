// Message attachments (task 537): validation, redaction, workspace paths, the agent's note, and RunService delivery.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, Redactor, type NodeAttachment, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { messageWithAttachments, validateAttachments, type AttachmentStore } from './attachments.js';
import { RunService, type RunDispatcher } from './service.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64');
const limits = DEFAULT_CONFIG.attachments;
const NOW = new Date('2026-11-29T15:30:12Z');
const redactor = new Redactor();
const redact = (t: string) => redactor.redactString(t);

describe('validateAttachments', () => {
  it('detects images by their bytes, keeps files with their type, names them uniquely under attachments/<date>/', async () => {
    const out = await validateAttachments(
      [
        { name: 'image.png', mime: 'image/png', data: b64(PNG) },
        { name: 'image.png', mime: 'image/png', data: b64(PNG) },
        // A JPEG the browser called something else is still an image of its real type.
        { name: 'photo', mime: 'application/octet-stream', data: b64(JPEG) },
        { name: 'Знімок екрана.log', mime: '', data: b64('started\n') },
        // Not a raster image: an SVG goes as a file.
        { name: 'logo.svg', mime: 'image/svg+xml', data: b64('<svg xmlns="http://www.w3.org/2000/svg"/>') },
      ],
      limits,
      redact,
      NOW,
    );
    // The name as given; the workspace path in ASCII, and the agent is told both (VM-2648).
    expect(out[3]).toMatchObject({ name: '153012-Знімок екрана.log' });
    expect(
      messageWithAttachments(
        '',
        out.map((a) => ({ ...a, artifact_id: null })),
      ),
    ).toContain(`- ${out[3]!.path} (text/plain, 1 KB) — named "153012-Знімок екрана.log"`);
    expect(out.map((a) => [a.path.replace(/-[0-9a-f]{8}(?=\.log$)/, '-<hash>'), a.kind, a.mime])).toEqual([
      ['attachments/2026-11-29/153012-image.png', 'image', 'image/png'],
      ['attachments/2026-11-29/153012-image-2.png', 'image', 'image/png'],
      ['attachments/2026-11-29/153012-photo', 'image', 'image/jpeg'],
      // Untyped text is announced as plain text (task 556).
      ['attachments/2026-11-29/153012-<hash>.log', 'file', 'text/plain'],
      ['attachments/2026-11-29/153012-logo.svg', 'file', 'image/svg+xml'],
    ]);
  });

  // A missing folder gives the error on the copy's stream, as a full disk does. An error nobody caught would fail the
  // test run (and end a master).
  it('a redacted copy that cannot be written refuses the message with the reason (VM-2442)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-att-'));
    try {
      const file = join(dir, 'upload');
      await writeFile(file, 'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123\n'); // secret-scan: allow (fake)
      const attach = (copy: string) =>
        validateAttachments([{ name: 'build.log', mime: 'text/plain', upload_id: 'u' } as never], limits, redact, NOW, {
          upload: () => ({ file, size: 48 }) as never,
          tempPath: () => Promise.resolve(copy),
        });
      await expect(attach(join(dir, 'copy'))).resolves.toMatchObject([{ redacted: true }]);
      await expect(attach(join(dir, 'missing', 'copy'))).rejects.toThrow(/ENOENT/);
      await new Promise((r) => setImmediate(r));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('redacts secrets from text files with the redaction rules; binary files stay as they are', async () => {
    const log =
      'deploy ok\nGITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123\nANTHROPIC sk-ant-api03-secretsecretsecret\n'; // secret-scan: allow (fake)
    const [text, bin] = await validateAttachments(
      [
        { name: 'deploy.log', mime: 'text/plain', data: b64(log) },
        { name: 'blob.bin', mime: 'application/octet-stream', data: b64(Buffer.from([0, 1, 2, 0x67, 0x68, 0x70])) },
      ],
      limits,
      redact,
      NOW,
    );
    expect(text!.redacted).toBe(true);
    expect(text!.bytes!.toString()).toContain('deploy ok');
    expect(text!.bytes!.toString()).not.toMatch(/ghp_abc|sk-ant-api03/);
    expect(bin!.redacted).toBe(false);
    expect([...bin!.bytes!]).toEqual([0, 1, 2, 0x67, 0x68, 0x70]);
  });

  // Task 556 (security session 60): redaction trusts the client's claimed type. Browsers type `.ts` as video/mp2t,
  // `.pem` as application/x-x509-ca-cert, `.key` as application/pgp-keys — plain UTF-8 text that is saved unredacted.
  it('redacts UTF-8 text files whatever type the client claims (task 556)', async () => {
    const src = 'export const token = "ghp_abcdefghijklmnopqrstuvwxyz0123";\n'; // secret-scan: allow (fake)
    const out = await validateAttachments(
      [
        { name: 'config.ts', mime: 'video/mp2t', data: b64(src) },
        { name: 'key.pem', mime: 'application/x-x509-ca-cert', data: b64(src) },
      ],
      limits,
      redact,
      NOW,
    );
    for (const a of out) {
      expect(a.bytes!.toString()).not.toContain('ghp_abc');
      expect(a).toMatchObject({ mime: 'text/plain', redacted: true });
    }
  });

  it('refuses too many, too large and unaccepted attachments (config attachments)', async () => {
    const one = { name: 'a.txt', mime: 'text/plain', data: b64('x') };
    await expect(validateAttachments(Array(11).fill(one), limits, redact, NOW)).rejects.toThrow(
      /at most 10 attachments/,
    );
    const big = Buffer.alloc(2 * 1024 * 1024 + 1);
    PNG.copy(big);
    const small = { ...limits, image_max_mb: 2, file_max_mb: 1, total_max_mb: 3 };
    await expect(validateAttachments([{ name: 'big.png', data: b64(big) }], small, redact, NOW)).rejects.toThrow(
      expect.objectContaining({ statusCode: 413, message: expect.stringMatching(/larger than 2 MB/) }),
    );
    await expect(
      validateAttachments([{ name: 'big.log', data: b64(Buffer.alloc(1024 * 1024 + 1, 0x61)) }], small, redact, NOW),
    ).rejects.toThrow(/file big.log is larger than 1 MB/);
    const mb = b64(Buffer.alloc(900 * 1024, 0x61));
    await expect(
      validateAttachments(
        Array.from({ length: 4 }, (_, i) => ({ name: `${i}.txt`, data: mb })),
        small,
        redact,
        NOW,
      ),
    ).rejects.toThrow(/larger than 3 MB together/);
    await expect(
      validateAttachments(
        [{ name: 'a.zip', mime: 'application/zip', data: b64('PK') }],
        { ...limits, file_types: ['text/*', 'application/pdf'] },
        redact,
        NOW,
      ),
    ).rejects.toThrow(expect.objectContaining({ statusCode: 415 }));
    // An image type the owner turned off goes as a file.
    const [gif] = await validateAttachments(
      [{ name: 'a.gif', data: b64('GIF89a......') }],
      { ...limits, image_types: ['image/png'] },
      redact,
      NOW,
    );
    expect(gif!.kind).toBe('file');
  });
});

describe('messageWithAttachments', () => {
  it('tells the agent where images and files are; text first, never empty with attachments', () => {
    const refs = [
      {
        artifact_id: null,
        name: 'a.png',
        mime: 'image/png',
        size: 2048,
        kind: 'image' as const,
        path: 'attachments/d/a.png',
      },
      {
        artifact_id: null,
        name: 'b.log',
        mime: 'text/plain',
        size: 3 * 1024 * 1024,
        kind: 'file' as const,
        path: 'attachments/d/b.log',
        redacted: true,
      },
    ];
    const msg = messageWithAttachments('Why does this fail?', refs);
    expect(msg.startsWith('Why does this fail?\n\n[The owner attached an image')).toBe(true);
    expect(msg).toContain('- attachments/d/a.png (image/png, 2 KB)');
    expect(msg).toContain('- attachments/d/b.log (text/plain, 3.0 MB, secrets redacted)');
    expect(messageWithAttachments('', refs.slice(0, 1))).toMatch(/^\[The owner attached an image/);
    expect(messageWithAttachments('plain', [])).toBe('plain');
  });
});

describe('RunService with attachments', () => {
  let mdb: MasterDatabase;
  let runs: RunService;
  let calls: { op: string; text: string; files: NodeAttachment[] }[];
  let stored: string[];
  const store: AttachmentStore = {
    put: (run, a) => {
      stored.push(`${run.id}:${a.name}:${a.bytes!.length}`);
      return Promise.resolve(`01M8A00000000000000000AT${String(stored.length).padStart(2, '0')}`);
    },
  };
  const dispatcher: RunDispatcher = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    input: (_r, text, files = []) => (calls.push({ op: 'input', text, files }), Promise.resolve()),
    resume: (_r, text, files = []) => (calls.push({ op: 'resume', text, files }), Promise.resolve()),
    steer: (_r, text, _by, files = []) => (calls.push({ op: 'steer', text, files }), Promise.resolve()),
  };
  let project: { id: string };
  let nodeId: string;
  const mkRun = ({ status, session_ref, ...extra }: Partial<Run>) => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'chat',
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort: 'medium',
      node_id: nodeId,
      ...extra,
    } as never) as Run;
    return mdb.repos.runs.update(run.id, { status, session_ref: session_ref ?? null } as never) as Run;
  };

  beforeEach(() => {
    mdb = memoryDb();
    project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
    calls = [];
    stored = [];
    runs = new RunService({
      db: mdb,
      repos: mdb.repos,
      events: new EventBus({ repos: mdb.repos, transaction: mdb.transaction }),
      dispatcher,
      attachmentStore: store,
      redact,
      now: () => NOW.getTime(),
    });
  });
  afterEach(() => mdb.close());

  it('input: stored as artifacts, delivered with the note and the node attachments, listed in the run.input event', async () => {
    const run = mkRun({ status: 'running' } as never);
    await runs.input(run, 'Look at this', 'owner', [
      { name: 'shot.png', mime: 'image/png', data: b64(PNG) },
      { name: 'build.log', mime: 'text/plain', data: b64('npm ERR! code 1\n') },
    ]);
    expect(stored).toEqual([`${run.id}:153012-shot.png:20`, `${run.id}:153012-build.log:16`]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toMatch(/^Look at this\n\n\[The owner attached an image/);
    expect(calls[0]!.text).toContain('attachments/2026-11-29/153012-build.log (text/plain, 1 KB)');
    expect(calls[0]!.files).toEqual([
      {
        path: 'attachments/2026-11-29/153012-shot.png',
        mime: 'image/png',
        kind: 'image',
        data: b64(PNG),
        artifact_id: '01M8A00000000000000000AT01',
      },
      expect.objectContaining({ path: 'attachments/2026-11-29/153012-build.log', kind: 'file' }),
    ]);
    const [ev] = mdb.repos.events.list({ type: 'run.input' });
    expect(ev!.summary).toMatch(/message from owner: Look at this \(\+2 attachments\)$/);
    expect(ev!.data).toMatchObject({
      text: 'Look at this',
      attachments: [
        { artifact_id: '01M8A00000000000000000AT01', name: '153012-shot.png', kind: 'image', size: 20 },
        { artifact_id: '01M8A00000000000000000AT02', name: '153012-build.log', kind: 'file' },
      ],
    });
    // No bytes in the event.
    expect(JSON.stringify(ev!.data)).not.toContain(b64(PNG));
  });

  it('an idle session resumes with the attachments; a message of attachments only is fine; steer carries them', async () => {
    const idle = mkRun({ status: 'idle', session_ref: 'S1' } as never);
    await runs.input(idle, '', 'owner', [{ name: 'a.png', data: b64(PNG) }]);
    expect(calls[0]).toMatchObject({ op: 'resume', files: [expect.objectContaining({ kind: 'image' })] });
    expect(calls[0]!.text).toMatch(/^\[The owner attached an image/);
    const dev = mkRun({ mode: 'dev', status: 'running' } as never);
    await runs.steer(dev, 'like this', 'owner', [{ name: 'b.jpg', data: b64(JPEG) }]);
    expect(calls[1]).toMatchObject({ op: 'steer', files: [expect.objectContaining({ mime: 'image/jpeg' })] });
    expect(mdb.repos.events.list({ type: 'run.steer' })[0]!.data).toMatchObject({
      text: 'like this',
      attachments: [expect.objectContaining({ name: '153012-b.jpg' })],
    });
  });

  it('a Codex session mid-turn queues the message with its attachments and resumes with them', async () => {
    const codex = mkRun({ status: 'running', provider: 'codex', model: 'gpt-6-luna', session_ref: 'T1' } as never);
    await runs.input(codex, 'see log', 'owner', [{ name: 'x.log', data: b64('boom\n') }]);
    expect(calls).toEqual([]);
    runs.idle(mdb.repos.runs.get(codex.id) as Run, 'answered', 'system');
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([
      expect.objectContaining({
        op: 'resume',
        text: expect.stringContaining('see log\n\n[The owner attached a file'),
        files: [expect.objectContaining({ path: 'attachments/2026-11-29/153012-x.log' })],
      }),
    ]);
    // Stored once, published once (as queued): the resume does not repeat it in the chat.
    expect(stored).toHaveLength(1);
    expect(mdb.repos.events.list({ type: 'run.input' }).map((e) => e.data.queued)).toEqual([true]);
  });
});
