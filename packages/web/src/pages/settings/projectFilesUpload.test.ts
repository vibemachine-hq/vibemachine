import type { ProjectFileAdd } from '@vibem/shared';
import { ApiError, PROJECT_FILES_CHUNK_BYTES } from '@vibem/shared/light';
import { describe, expect, it } from 'vitest';
import { droppedEntries, pickProblem, ProjectUpload, type PickedEntry, type UploadIo } from './projectFilesUpload.js';

const file = (path: string, size: number): PickedEntry => ({
  path,
  file: new File([new Uint8Array(size)], path.split('/').at(-1)!, { lastModified: 5 }),
});

/** A master that keeps what arrives; `fail` may refuse or lose a piece before or after it is kept. */
class FakeMaster implements UploadIo {
  readonly done = new Map<string, number>();
  readonly open = new Map<string, { path: string; size: number; got: number }>();
  readonly pieces: [path: string, offset: number, size: number][] = [];
  announced: ProjectFileAdd[] = [];
  waits = 0;
  fail: (piece: { path: string; offset: number }, when: 'before' | 'after') => Error | null = () => null;

  announce: UploadIo['announce'] = (_id, entries) => {
    this.announced.push(...entries);
    return Promise.resolve({
      results: entries.map((e) => {
        if (e.type === 'dir' || this.done.has(e.path))
          return { path: e.path, state: 'done' as const, upload_id: null, offset: 0 };
        const id = `u:${e.path}`;
        const u = this.open.get(id) ?? { path: e.path, size: e.size!, got: 0 };
        this.open.set(id, u);
        return { path: e.path, state: 'upload' as const, upload_id: id, offset: u.got };
      }),
    });
  };

  send: UploadIo['send'] = async (_id, upload, offset, piece, onProgress) => {
    await Promise.resolve();
    const u = this.open.get(upload);
    if (!u) throw new ApiError(404, 'not_found', 'upload not found');
    if (offset !== u.got)
      throw new ApiError(409, 'conflict', 'go on from there', { reason: 'offset_mismatch', offset: u.got });
    const before = this.fail({ path: u.path, offset }, 'before');
    if (before) throw before;
    onProgress(piece.size);
    this.pieces.push([u.path, offset, piece.size]);
    u.got += piece.size;
    const done = u.got === u.size;
    if (done) {
      this.open.delete(upload);
      this.done.set(u.path, u.size);
    }
    const after = this.fail({ path: u.path, offset }, 'after');
    if (after) throw after;
    return { offset: u.got, done };
  };

  wait: UploadIo['wait'] = () => {
    this.waits++;
    return Promise.resolve();
  };
}

const lost = () => new ApiError(0, 'internal', 'the connection was lost');

describe('ProjectUpload', () => {
  it('sends every file in pieces, empty files and empty folders too', async () => {
    const m = new FakeMaster();
    const big = PROJECT_FILES_CHUNK_BYTES + 10;
    const u = new ProjectUpload(
      'p',
      [file('a/big', big), file('a/none', 0), { path: 'a/dir', file: null }],
      () => {},
      m,
    );
    await u.run();
    expect(u.state).toMatchObject({ status: 'done', files: 2, filesDone: 2, bytes: big, bytesDone: big });
    expect(m.pieces.filter(([p]) => p === 'a/big')).toEqual([
      ['a/big', 0, PROJECT_FILES_CHUNK_BYTES],
      ['a/big', PROJECT_FILES_CHUNK_BYTES, 10],
    ]);
    expect(m.done.get('a/none')).toBe(0);
    expect(m.announced).toContainEqual({ path: 'a/dir', type: 'dir' });
  });

  it('goes on from what the master has when the same files are added again', async () => {
    const m = new FakeMaster();
    m.done.set('one', 4);
    m.open.set('u:two', { path: 'two', size: 9, got: 6 });
    const u = new ProjectUpload('p', [file('one', 4), file('two', 9)], () => {}, m);
    await u.run();
    expect(m.pieces).toEqual([['two', 6, 3]]);
    expect(u.state).toMatchObject({ status: 'done', bytesDone: 13 });
  });

  it('waits out a lost connection, also when only the answer was lost', async () => {
    const m = new FakeMaster();
    const failures: ('before' | 'after')[] = ['before', 'before', 'after'];
    m.fail = (_p, when) => (failures[0] === when ? (failures.shift(), lost()) : null);
    const seen: boolean[] = [];
    const u: ProjectUpload = new ProjectUpload('p', [file('x', 5)], () => seen.push(u.state.waiting), m);
    await u.run();
    expect(u.state).toMatchObject({ status: 'done', waiting: false, bytesDone: 5 });
    expect(m.waits).toBe(3);
    expect(seen).toContain(true);
    expect(m.pieces).toEqual([['x', 0, 5]]);
  });

  it('ends with the reason of a refusal and sends nothing more', async () => {
    const m = new FakeMaster();
    m.fail = ({ path }) => (path === 'b' ? new ApiError(413, 'bad_request', 'the disk of the master is full') : null);
    const u = new ProjectUpload(
      'p',
      ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((p) => file(p, 3)),
      () => {},
      m,
    );
    await u.run();
    expect(u.state).toMatchObject({ status: 'failed', error: 'The disk of the master is full.' });
    await new Promise((r) => setTimeout(r, 0));
    expect(m.done.has('g')).toBe(false);
  });

  it('stops between pieces and changes nothing after that', async () => {
    const m = new FakeMaster();
    const u: ProjectUpload = new ProjectUpload('p', [file('x', PROJECT_FILES_CHUNK_BYTES * 3)], () => {}, m);
    m.fail = (_p, when) => (when === 'after' ? (u.stop(), null) : null);
    await u.run();
    expect(u.state.status).toBe('stopped');
    expect(m.pieces).toHaveLength(1);
  });
});

describe('picking', () => {
  it('refuses more than the limit, unusable names and nothing', () => {
    expect(pickProblem([file('a', 10)], 100)).toBeNull();
    expect(pickProblem([file('a', 2048)], 1024)).toBe("2 KB is more than the 1 KB this project's files may take.");
    expect(pickProblem([file('a\\b', 1)], 100)).toMatch(/^a\\b: .*backslash/);
    expect(pickProblem([], 100)).toMatch(/nothing to add/);
  });

  it('walks dropped folders with their empty ones, below the open folder', async () => {
    const f = { isFile: true, name: 'f', file: (ok: (f: File) => void) => ok(new File(['x'], 'f')) };
    const folder = (name: string, children: unknown[]) => ({
      isFile: false,
      name,
      createReader: () => {
        const left = [children, []];
        return { readEntries: (ok: (e: unknown[]) => void) => ok(left.shift()!) };
      },
    });
    const top = folder('game', [f, folder('empty', [])]);
    const got = await droppedEntries({ items: [{ webkitGetAsEntry: () => top }], files: [] } as never, 'data');
    expect(got.map((e) => [e.path, e.file !== null])).toEqual([
      ['data/game/f', true],
      ['data/game/empty', false],
    ]);
  });
});
