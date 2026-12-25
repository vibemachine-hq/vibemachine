import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InboxItem } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReasonDialog } from './ReasonDialog.js';

const at = '2026-12-06T12:00:00.000Z';
const base: InboxItem = {
  id: '01JITEM0000000000000000001',
  version: 1,
  project_id: '01JPROJ0000000000000000001',
  type: 'owner_task',
  title: 'Check the checkout on a real phone',
  context: '',
  options: [
    { key: 'done', label: 'Done — it works' },
    { key: 'failed', label: 'Failed' },
  ],
  default_option: null,
  urgency: 'normal',
  blocking: false,
  task_ids: ['01JTASK0000000000000000001'],
  tasks: [{ key: 'SH-198', title: 'Mobile checkout layout', status: 'waiting' }] as InboxItem['tasks'],
  run_id: null,
  gate: null,
  status: 'open',
  auto_resolve_after: null,
  auto_resolve_at: null,
  answer: null,
  thread: [],
  created_by: 'owner',
  created_at: at,
};

const render = (item: InboxItem, option: string, text = '') =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ReasonDialog item={item} option={option} initialText={text} onCancel={() => {}} onSend={() => {}} />
    </QueryClientProvider>,
  );

describe('ReasonDialog (VM-931)', () => {
  it('owner check Failed: title, required field, screenshots, where it goes, red send disabled while empty', () => {
    const html = render(base, 'failed');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('Failed: Check the checkout on a real phone');
    expect(html).toContain('Owner check · SH-198 Mobile checkout layout');
    expect(html).toContain('What you saw (required)');
    expect(html).toContain('0 of at least 20 characters');
    expect(html).toContain('Paste, drop or choose screenshots');
    expect(html).toContain('a note on SH-198; the task goes back to ready');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*style="background:var\(--red\)"[^>]*>Send as failed<\/button>/);
  });

  it('a decline keeps the note typed so far and offers quick reasons, no screenshots', () => {
    const html = render(
      {
        ...base,
        type: 'question',
        title: 'Cancel SH-180?',
        options: [
          { key: 'done', label: 'Done' },
          { key: 'declined', label: 'Declined' },
        ],
      },
      'declined',
      'It covers the refunds endpoint',
    );
    expect(html).toContain('Decline: Cancel SH-180?');
    expect(html).toContain('It covers the refunds endpoint');
    expect(html).toContain('30 chars');
    expect(html).toContain('Not a duplicate');
    expect(html).not.toContain('screenshots');
    expect(html).toMatch(/>Decline<\/button>/);
    // The title says it once, no quote below it (VM-2813).
    expect(html.match(/Cancel SH-180\?/g)).toHaveLength(1);
  });
});
