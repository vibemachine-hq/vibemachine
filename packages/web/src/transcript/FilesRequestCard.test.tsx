// Files for the owner (task VM-1414): the `files` card — name, size, type, Download, image and text previews.
import type { ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ChatRequestCard } from './ChatRequestCard.js';
import { fileSize, fileType, PREVIEW_LINES, previewKind, previewText } from './FilesRequestCard.js';

const req = (spec: Record<string, unknown>): ChatRequest => ({
  id: '01M96Z0000000000000000000A',
  project_id: '01M96Z0000000000000000000P',
  run_id: '01M96Z0000000000000000000R',
  kind: 'files',
  spec,
  state: 'answered',
  answer: { shown: true },
  summary: 'shown: 2 files',
  resolved_by: 'system',
  delivered_to: null,
  created_by: 'controller:01M96Z0000000000000000000P',
  created_at: '2026-12-09T01:00:00.000Z',
  resolved_at: '2026-12-09T01:00:00.000Z',
  expires_at: '2026-12-16T01:00:00.000Z',
});

const render = (r: ChatRequest) =>
  renderToString(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <ChatRequestCard request={r} />
      </QueryClientProvider>
    </MemoryRouter>,
  );

describe('files card (VM-1414)', () => {
  it('lists every file with name, type, size and a download link; images inline; text behind Preview', () => {
    const html = render(
      req({
        title: 'GitHub rulesets',
        text: 'Import under **Settings → Rules**.',
        files: [
          {
            artifact_id: '01M96Z00000000000000000AA1',
            name: 'ruleset-main.json',
            mime: 'application/json',
            size: 2048,
          },
          { artifact_id: '01M96Z00000000000000000AA2', name: 'shot.png', mime: 'image/png', size: 1_572_864 },
          { artifact_id: '01M96Z00000000000000000AA3', name: 'bundle.zip', mime: 'application/zip', size: 300 },
        ],
      }),
    );
    expect(html).toContain('data-kind="files"');
    expect(html).toContain('GitHub rulesets');
    expect(html).toContain('Settings → Rules</strong>');
    expect(html).toContain('Files from');
    expect(html.match(/data-chat-file=/g)).toHaveLength(3);
    expect(html).toContain('href="/api/v1/artifacts/01M96Z00000000000000000AA1/content" download="ruleset-main.json"');
    expect(html).toContain('aria-label="Download bundle.zip"');
    expect(html).toContain('JSON · 2 KB');
    expect(html).toContain('PNG · 1.5 MB');
    expect(html).toContain('zip · 300 B');
    // The image previews inline; the JSON file offers Preview (loaded when opened); the zip has none.
    expect(html).toMatch(/<img[^>]+src="\/api\/v1\/artifacts\/01M96Z00000000000000000AA2\/content"/);
    expect(html.match(/>Preview</g)).toHaveLength(1);
  });

  it('a card without a title is named after its file(s)', () => {
    expect(render(req({ files: [{ artifact_id: '01M96Z00000000000000000AA1', name: 'a.sh', size: 9 }] }))).toContain(
      'a.sh',
    );
  });

  it('previews: kinds, JSON pretty-printed, at most PREVIEW_LINES lines', () => {
    expect(previewKind({ mime: 'image/png', size: 10 })).toBe('image');
    // SVG is never rendered inline (active content): its source previews as text.
    expect(previewKind({ mime: 'image/svg+xml', size: 10 })).toBe('text');
    expect(previewKind({ mime: 'text/x-shellscript', size: 10 })).toBe('text');
    expect(previewKind({ mime: 'application/json', size: 10 })).toBe('text');
    expect(previewKind({ mime: 'application/json', size: 10 * 1024 * 1024 })).toBeNull();
    expect(previewKind({ mime: 'application/zip', size: 10 })).toBeNull();
    expect(previewText('{"a":1,"b":[2]}', 'application/json')).toEqual({
      text: '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}',
      more: 0,
    });
    expect(previewText('{broken', 'application/json').text).toBe('{broken');
    const long = Array.from({ length: PREVIEW_LINES + 5 }, (_, i) => `line ${i}`).join('\n');
    const cut = previewText(long, 'text/plain');
    expect(cut.text.split('\n')).toHaveLength(PREVIEW_LINES);
    expect(cut.more).toBe(5);
    expect(fileSize(512)).toBe('512 B');
    expect(fileType('notes', 'text/plain')).toBe('text');
    expect(fileType('x.bin', 'application/octet-stream')).toBe('bin');
  });
});
