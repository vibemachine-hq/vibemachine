// Composer attachments (task 537): image box math, pasted names, limits, payload, and what the transcript shows.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run, Terminal } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ControllerChat, ownerBlocks } from '../pages/controller/ControllerChat.js';
import { DockerfileDialog } from '../pages/workbench/WorkspaceHelpers.js';
import { NewWorkshopDialog } from '../pages/workshop/NewWorkshop.js';
import { buildBlocks } from '../transcript/model.js';
import { TranscriptView } from '../transcript/Transcript.js';
import {
  DEFAULT_ATTACHMENT_LIMITS,
  draftsProblem,
  filesOf,
  fitWithin,
  formatSize,
  pastedName,
  toPayload,
  type AttachmentDraft,
} from './attachmentsModel.js';

const draft = (size: number, extra: Partial<AttachmentDraft> = {}): AttachmentDraft => ({
  id: `d${size}`,
  name: 'a.png',
  mime: 'image/png',
  kind: 'image',
  size,
  data: 'AAAA',
  ...extra,
});

describe('composer attachments (task 537)', () => {
  it('downscales the long side to the limit, keeping the aspect; small images stay', () => {
    expect(fitWithin(4032, 3024, 2000)).toEqual({ width: 2000, height: 1500 });
    expect(fitWithin(1080, 2400, 2000)).toEqual({ width: 900, height: 2000 });
    expect(fitWithin(1999, 10, 2000)).toBeNull();
  });

  it('names pasted images by time, formats sizes, checks count and total, builds the API payload', () => {
    expect(pastedName('image/png', new Date(2026, 10, 29, 15, 30, 12))).toBe('pasted-2026-11-29-153012.png');
    expect(pastedName('image/jpeg', new Date(2026, 0, 2, 3, 4, 5))).toBe('pasted-2026-01-02-030405.jpg');
    expect([0, 5, 1023, 1024].map(formatSize)).toEqual(['0 B', '5 B', '1023 B', '1 KB']);
    expect(formatSize(1536)).toBe('2 KB');
    expect(formatSize(5 * 1024 * 1024)).toBe('5.0 MB');
    const limits = { ...DEFAULT_ATTACHMENT_LIMITS, max_files: 2, total_max_mb: 1 };
    expect(draftsProblem([draft(10), draft(20)], limits)).toBeNull();
    expect(draftsProblem([draft(1), draft(2), draft(3)], limits)).toMatch(/At most 2/);
    expect(draftsProblem([draft(1024 * 1024 + 1)], limits)).toMatch(/over the 1 MB limit of a message/);
    expect(toPayload([draft(10, { preview: 'data:…', note: 'x' })])).toEqual([
      { name: 'a.png', mime: 'image/png', data: 'AAAA' },
    ]);
  });

  it('takes files from a drop and from clipboard items (a pasted screenshot)', () => {
    const f = new File(['x'], 'shot.png', { type: 'image/png' });
    expect(filesOf({ files: [f] as unknown as FileList, items: [] as unknown as DataTransferItemList })).toEqual([f]);
    const items = [
      { kind: 'string', getAsFile: () => null },
      { kind: 'file', getAsFile: () => f },
    ] as unknown as DataTransferItemList;
    expect(filesOf({ files: [] as unknown as FileList, items })).toEqual([f]);
    expect(filesOf(null)).toEqual([]);
  });

  it("shows the owner's images inline (artifact, ≤ 320 px, opens full size) and files as chips", () => {
    const refs = [
      {
        artifact_id: 'A1',
        name: '153012-shot.png',
        mime: 'image/png',
        size: 2048,
        kind: 'image',
        path: 'attachments/d/153012-shot.png',
      },
      {
        artifact_id: 'A2',
        name: '153012-build.log',
        mime: 'text/plain',
        size: 4096,
        kind: 'file',
        path: 'attachments/d/153012-build.log',
      },
    ];
    const [block] = ownerBlocks([
      { id: 'E1', ts: '2026-11-29T15:30:12Z', actor: 'owner', data: { text: 'look', attachments: refs } },
    ]);
    const html = renderToString(<TranscriptView blocks={[block!]} live={false} />);
    expect(html).toContain('src="/api/v1/artifacts/A1/content"');
    // The height is reserved before the picture loads, and a click opens the viewer (VM-3121).
    expect(html).toContain('h-[320px]');
    expect(html).toMatch(/<button[^>]+aria-label="View [^"]*shot\.png"/);
    expect(html).not.toContain('picture-carousel');
    expect(html).toContain('href="/api/v1/artifacts/A2/content"');
    expect(html).toContain('153012-build.log');
    expect(html).toContain('4 KB');
    // Steer owner events from the node transcript carry the same refs.
    const blocks = buildBlocks(
      [
        {
          seq: 3,
          at: '2026-11-29T15:31:00Z',
          events: [{ kind: 'owner', action: 'steer', text: 'see', by: 'owner', attachments: refs }],
        },
      ],
      undefined,
    );
    expect(blocks[0]).toMatchObject({
      type: 'owner',
      attachments: [
        { artifactId: 'A1', kind: 'image' },
        { artifactId: 'A2', kind: 'file' },
      ],
    });
  });

  it('every chat composer offers paste/drop and the file and photo pickers (phone: accept="image/*")', () => {
    const c = new QueryClient();
    const run = { id: 'R1', status: 'running', provider: 'claude', model: 'm' } as Run;
    c.setQueryData(['controller', 'global'], run);
    c.setQueryData(['runs', 'R1', 'inputs'], []);
    const html = renderToString(
      <QueryClientProvider client={c}>
        <ControllerChat
          queryKey={['controller', 'global']}
          load={() => Promise.reject(new Error('unused'))}
          send={() => Promise.reject(new Error('unused'))}
          scope="controller:global"
          intro={null}
          placeholder="Message"
        />
      </QueryClientProvider>,
    );
    expect(html).toContain('aria-label="Attach files"');
    expect(html).toContain('aria-label="Attach a photo"');
    expect(html).toMatch(/<input type="file" accept="image\/\*" multiple=""/);
    expect(html).toContain('paste or drop images and files');
  });

  it('the Workbench quick-ask and the New workshop dialog take attachments too (task 551)', () => {
    const wrap = (node: ReactNode) =>
      renderToString(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>{node}</MemoryRouter>
        </QueryClientProvider>,
      );
    const quickAsk = wrap(
      <DockerfileDialog
        terminal={{ id: '01M8T00000000000000000ABCD', branch: 'vibem/term-x' } as Terminal}
        project={{ id: 'P1', slug: 'demo', name: 'Demo' } as Project}
        onClose={() => {}}
      />,
    );
    const workshop = wrap(<NewWorkshopDialog onClose={() => {}} />);
    for (const html of [quickAsk, workshop]) {
      expect(html).toContain('aria-label="Attach files"');
      expect(html).toContain('aria-label="Attach a photo"');
      expect(html).toMatch(/<input type="file" accept="image\/\*" multiple=""/);
      expect(html).toMatch(/paste \/ drop it here|paste or drop them here/);
    }
  });
});
