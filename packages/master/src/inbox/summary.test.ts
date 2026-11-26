import type { InboxAnswer, InboxItem } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { answerSummary } from './service.js';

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
