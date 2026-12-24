// VM-2635: an upload outlives the composer that started it; one a reload cut off is named, never dropped silently.
import { describe, expect, it } from 'vitest';
import type { AttachmentDraft, UploadResult } from './attachmentsModel.js';
import { applyUploads, cancelUpload, restoreDrafts, subscribeUploads, trackUpload } from './uploads.js';

const big = (id: string, extra: Partial<AttachmentDraft> = {}): AttachmentDraft => ({
  id,
  name: `${id}.log`,
  mime: 'text/plain',
  kind: 'file',
  size: 8,
  progress: 0,
  ...extra,
});

/** An upload the test drives by hand. */
function start(id: string) {
  let progress!: (fraction: number) => void;
  let resolve!: (r: UploadResult) => void;
  let reject!: (e: Error) => void;
  let signal!: AbortSignal;
  const settled = trackUpload(id, (onProgress, s) => {
    progress = onProgress;
    signal = s;
    return new Promise((res, rej) => ((resolve = res), (reject = rej)));
  });
  return { settled, progress, resolve, reject, signal };
}

describe('uploads outlive their composer (VM-2635)', () => {
  it('a stored draft comes back while its upload runs, with its progress, and gets the result', async () => {
    const up = start('run');
    let calls = 0;
    const off = subscribeUploads(() => void calls++);
    up.progress(0.4);
    const back = restoreDrafts([big('run')]);
    expect(back).toEqual({ drafts: [big('run')], lost: null });
    const running = applyUploads(back.drafts).drafts;
    expect(running[0]?.progress).toBe(0.4);
    expect(applyUploads(running).drafts).toBe(running); // nothing new: the same array, no render loop
    up.resolve({ id: 'U1', size: 9 });
    await up.settled;
    off();
    expect(calls).toBe(2);
    // Finished while no composer showed it: found on the way back.
    const done = applyUploads(restoreDrafts([big('run')]).drafts);
    expect(done.failed).toEqual([]);
    expect(done.drafts[0]).toMatchObject({ upload_id: 'U1', size: 9, progress: undefined });
  });

  it('an upload that failed while the page was left says why', async () => {
    const up = start('bad');
    up.reject(new Error('bad.log could not be uploaded: disk full.'));
    expect(await up.settled).toBeNull();
    const back = restoreDrafts([big('bad'), big('ok', { data: 'aGk=', progress: undefined })]);
    expect(back.lost).toBeNull();
    const next = applyUploads(back.drafts);
    expect(next.failed).toEqual(['bad.log could not be uploaded: disk full.']);
    expect(next.drafts.map((d) => d.id)).toEqual(['ok']);
  });

  it('uploads a reload cut off are named; finished and inline files come back', () => {
    const kept = [
      big('up', { upload_id: 'U2', progress: undefined }),
      big('in', { data: 'aGk=', progress: undefined }),
    ];
    expect(restoreDrafts([...kept, big('cut')])).toEqual({
      drafts: kept,
      lost: 'cut.log was not uploaded: the page was closed or reloaded before the upload finished. Attach it again.',
    });
    expect(restoreDrafts([big('c1'), big('c2')]).lost).toMatch(
      /^c1\.log, c2\.log were not uploaded: .* Attach them again\.$/,
    );
    expect(restoreDrafts(kept).lost).toBeNull();
  });
});

describe('a file removed while it uploads (VM-2636)', () => {
  it('aborts the request; a late failure, progress or result is not reported', async () => {
    const failing = start('gone');
    const late = start('late');
    const other = start('other');
    cancelUpload('gone');
    cancelUpload('late');
    expect([failing.signal.aborted, late.signal.aborted, other.signal.aborted]).toEqual([true, true, false]);
    failing.progress(0.5);
    failing.reject(new Error('The upload of gone.log was cancelled.'));
    late.resolve({ id: 'U3', size: 8 });
    expect(await Promise.all([failing.settled, late.settled])).toEqual([null, null]);
    const drafts = [big('gone'), big('late'), big('other')];
    expect(applyUploads(drafts)).toEqual({ drafts, failed: [] });
  });

  it('a finished upload is forgotten without an abort; an unknown id is fine', async () => {
    const up = start('done');
    up.resolve({ id: 'U4', size: 8 });
    await up.settled;
    cancelUpload('done');
    cancelUpload('never');
    expect(up.signal.aborted).toBe(false);
    expect(applyUploads([big('done')]).drafts[0]?.upload_id).toBeUndefined();
  });
});
