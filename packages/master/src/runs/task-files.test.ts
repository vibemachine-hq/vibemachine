// A task's files for a run (task VM-150): own attachments only, oldest first, within the attachment limits.
import { DEFAULT_CONFIG, type Artifact, type Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { readArtifact, taskFilesLoader } from './task-files.js';

const task = { id: 'T1', key: 'VM-7', project_id: 'P1' } as Task;
const art = (id: string, over: Partial<Artifact>): Artifact =>
  ({
    id,
    project_id: 'P1',
    run_id: null,
    task_ids: ['T1'],
    kind: 'attachment',
    name: `${id}.log`,
    mime: 'text/plain',
    size: 4,
    created_at: `2026-11-30T10:00:0${id.slice(-1)}Z`,
    ...over,
  }) as Artifact;

describe('task files for a run (task VM-150)', () => {
  it('reads own attachments oldest first; images by type; run artifacts and other tasks are left out', async () => {
    const items = [
      art('a2', { name: '2.png', mime: 'image/png', kind: 'screenshot' }),
      art('a1', {}),
      art('a3', { run_id: 'R1' }),
      art('a4', { task_ids: ['T2'] }),
      art('a5', { name: 'd.svg', mime: 'image/svg+xml' }),
    ];
    const load = taskFilesLoader(
      { list: () => items, read: (a) => Promise.resolve(Buffer.from(a.id)) },
      () => DEFAULT_CONFIG.attachments,
    );
    const out = await load(task);
    expect(out.skipped).toBe(0);
    expect(out.files.map((f) => [f.name, f.kind, f.size, Buffer.from(f.data!, 'base64').toString()])).toEqual([
      ['a1.log', 'file', 2, 'a1'],
      ['2.png', 'image', 2, 'a2'],
      ['d.svg', 'file', 2, 'a5'],
    ]);
  });

  it('counts what is over max_files or total_max_mb (and duplicate names) as skipped', async () => {
    const MB = 1024 * 1024;
    const items = [
      art('a1', { size: 3 * MB }),
      art('a2', { size: 3 * MB }),
      art('a3', { size: 1 }),
      art('a4', { name: 'a3.log', size: 1 }),
    ];
    const read = (a: Artifact) => Promise.resolve(Buffer.alloc(a.size));
    const limits = { ...DEFAULT_CONFIG.attachments, max_files: 5, total_max_mb: 5 };
    const out = await taskFilesLoader({ list: () => items, read }, () => limits)(task);
    expect(out.files.map((f) => f.name)).toEqual(['a1.log', 'a3.log']);
    expect(out.skipped).toBe(2);
    const two = await taskFilesLoader({ list: () => items, read }, () => ({ ...limits, max_files: 1 }))(task);
    expect([two.files.length, two.skipped]).toEqual([1, 3]);
  });

  it('readArtifact joins the chunks', async () => {
    async function* chunks() {
      yield new Uint8Array([104, 105]);
      yield new Uint8Array([33]);
    }
    expect((await readArtifact(chunks())).toString()).toBe('hi!');
  });
});
