// Task VM-2106: large files go up with progress before the message is sent (upload_id in the payload); past the
// limits the composer says clearly why. Rendered like the other composer tests (server-side, no DOM).
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AttachmentTray, type ComposerAttachments } from './Attachments.js';
import {
  DEFAULT_ATTACHMENT_LIMITS,
  UPLOAD_ABOVE_BYTES,
  draftsProblem,
  prepareFile,
  toPayload,
  uploadError,
  type AttachmentDraft,
} from './attachmentsModel.js';

const MB = 1024 * 1024;
const limits = { ...DEFAULT_ATTACHMENT_LIMITS, file_max_mb: 100, total_max_mb: 200 };

/** A composer's attachments in a given state. */
function composer(drafts: AttachmentDraft[], extra: Partial<ComposerAttachments> = {}): ComposerAttachments {
  const noop = () => undefined;
  return {
    drafts,
    limits,
    busy: drafts.some((d) => d.progress !== undefined && !d.upload_id),
    error: null,
    problem: draftsProblem(drafts, limits),
    add: async () => undefined,
    remove: noop,
    replace: async () => undefined,
    clear: noop,
    ids: () => drafts.map((d) => d.id),
    payload: () => toPayload(drafts),
    onPaste: noop,
    pickFiles: () => false,
    setPicker: noop,
    dragging: false,
    dropProps: { onDragEnter: noop, onDragOver: noop, onDragLeave: noop, onDrop: noop },
    ...extra,
  };
}

const big = (size: number, extra: Partial<AttachmentDraft> = {}): AttachmentDraft => ({
  id: `f${size}`,
  name: 'dump.tar',
  mime: 'application/x-tar',
  kind: 'file',
  size,
  ...extra,
});

describe('an empty file (task VM-2683)', () => {
  it.each(['text/plain', 'image/png', ''])('is refused by name when it is picked (%j)', async (type) => {
    await expect(prepareFile(new File([], 'empty.txt', { type }), limits)).rejects.toThrow(
      'empty.txt is empty (0 B), so it was not added.',
    );
  });
});

describe('large attachment uploads (task VM-2106)', () => {
  it('a file over the inline size becomes an upload draft without reading it; over file_max_mb it is refused', async () => {
    const file = new File([new Uint8Array(UPLOAD_ABOVE_BYTES + 1)], 'dump.tar', { type: 'application/x-tar' });
    const draft = await prepareFile(file, limits);
    expect(draft).toMatchObject({ name: 'dump.tar', kind: 'file', size: UPLOAD_ABOVE_BYTES + 1, progress: 0 });
    expect(draft.data).toBeUndefined();
    const huge = { size: 101 * MB, name: 'huge.iso', type: '' } as File;
    await expect(prepareFile(huge, limits)).rejects.toThrow('huge.iso is 101.0 MB, over the 100 MB limit for a file.');
  });

  it('the tray shows the upload progress; sending waits; the payload names the upload', () => {
    const uploading = big(60 * MB, { progress: 0.42 });
    const att = composer([uploading]);
    expect(att.busy).toBe(true);
    const html = renderToString(<AttachmentTray att={att} />);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="42"');
    expect(html).toContain('aria-label="Uploading dump.tar"');
    expect(html).toContain(' · uploading 42 %');
    expect(html).toContain('60.0 MB');
    expect(html).toContain('width:42%');
    expect(html).not.toContain('Preparing…');
    const done = big(60 * MB, { upload_id: '01M9X0000000000000000000U1' });
    const doneHtml = renderToString(<AttachmentTray att={composer([done])} />);
    expect(doneHtml).not.toContain('progressbar');
    expect(toPayload([done, { ...big(10), id: 'x', name: 'a.txt', mime: 'text/plain', data: 'aGk=' }])).toEqual([
      { name: 'dump.tar', mime: 'application/x-tar', upload_id: '01M9X0000000000000000000U1' },
      { name: 'a.txt', mime: 'text/plain', data: 'aGk=' },
    ]);
  });

  it('past the limits the composer says why: message total, the master’s 413, a failed connection', () => {
    const over = [big(150 * MB, { id: 'a', upload_id: 'U1' }), big(60 * MB, { id: 'b', upload_id: 'U2' })];
    const problem = draftsProblem(over, limits);
    expect(problem).toBe('The attachments are 210.0 MB together, over the 200 MB limit of a message — remove some.');
    const html = renderToString(<AttachmentTray att={composer(over)} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('over the 200 MB limit of a message');
    expect(uploadError(413, 'dump.tar', 'dump.tar is larger than 100 MB (config attachments.file_max_mb)')).toBe(
      'dump.tar is larger than 100 MB (config attachments.file_max_mb).',
    );
    expect(uploadError(413, 'dump.tar')).toBe('dump.tar is larger than the upload limit.');
    expect(uploadError(0, 'dump.tar')).toBe('dump.tar could not be uploaded (HTTP error).');
    const failed = renderToString(
      <AttachmentTray att={composer([], { error: uploadError(413, 'dump.tar', 'dump.tar is larger than 100 MB') })} />,
    );
    expect(failed).toContain('dump.tar is larger than 100 MB.');
  });
});
