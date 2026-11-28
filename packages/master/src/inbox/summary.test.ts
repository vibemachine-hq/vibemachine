import type { InboxAnswer, InboxItem } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { answerSummary, messageSummary } from './service.js';

describe('inbox answer summaries (task 327)', () => {
  const item = {
    options: [
      { key: 'mem', label: 'In-memory cache' },
      { key: 'b', label: 'Redis' },
    ],
  } as unknown as Pick<InboxItem, 'options'>;
  it('show the option label, the key only when unknown, plus the text', () => {
    expect(answerSummary(item, { option: 'mem' } as InboxAnswer)).toBe('In-memory cache');
    expect(answerSummary(item, { option: 'b', text: 'only for now' } as InboxAnswer)).toBe('Redis: only for now');
    expect(answerSummary(item, { option: 'zzz' } as InboxAnswer)).toBe('zzz');
    expect(answerSummary(item, { text: 'free text' } as InboxAnswer)).toBe('free text');
  });
});

describe('inbox message summaries (task 461)', () => {
  it('join title and message with a colon unless the title ends in punctuation', () => {
    expect(messageSummary('Pick a cache', 'why not Redis?')).toBe('Pick a cache: why not Redis?');
    expect(messageSummary('Check backups for every month.', 'Discussion request failed: x')).toBe(
      'Check backups for every month. Discussion request failed: x',
    );
    expect(messageSummary('Run runbook X now?', 'note')).toBe('Run runbook X now? note');
    expect(messageSummary('t', 'x'.repeat(300))).toHaveLength(203);
  });
});
