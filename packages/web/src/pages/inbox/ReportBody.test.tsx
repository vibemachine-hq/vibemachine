/** The weekly report body (task VM-1778): markdown without the screenshot links, which become a thumbnail grid. */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReportBody, splitReportShots } from './ReportBody.js';

const CONTEXT = [
  'Mon 7 Dec – Mon 14 Dec. Built from tasks, usage and memory; nothing to answer.',
  '',
  '### Done',
  '',
  '- [SH-1 Paging](/projects/shop/board?task=SH-1)',
  '',
  '### Screenshots',
  '',
  '- [SH-1 · orders](/api/v1/artifacts/01ABC/content)',
  '- [SH-2 · board](/api/v1/artifacts/01DEF/content)',
].join('\n');

describe('weekly report body (task VM-1778)', () => {
  it('takes the screenshot links out of the markdown', () => {
    const { text, shots } = splitReportShots(CONTEXT);
    expect(shots).toEqual([
      { name: 'SH-1 · orders', src: '/api/v1/artifacts/01ABC/content' },
      { name: 'SH-2 · board', src: '/api/v1/artifacts/01DEF/content' },
    ]);
    expect(text).not.toContain('Screenshots');
    expect(text.endsWith('- [SH-1 Paging](/projects/shop/board?task=SH-1)')).toBe(true);
  });

  it('keeps sections after the screenshots and leaves other links alone', () => {
    const { text, shots } = splitReportShots(`${CONTEXT}\n\n### Later\n\n- [x](/api/v1/artifacts/01XYZ/content)`);
    expect(shots).toHaveLength(2);
    expect(text).toContain('### Later\n\n- [x](/api/v1/artifacts/01XYZ/content)');
  });

  it('renders the thumbnails with their names', () => {
    const html = renderToStaticMarkup(<ReportBody context={CONTEXT} />);
    expect(html).toContain('src="/api/v1/artifacts/01ABC/content"');
    expect(html).toContain('aria-label="View SH-2 · board"');
    expect(html).toContain('UI changes');
    expect(html).toContain('data-testid="report-body"');
  });
});
