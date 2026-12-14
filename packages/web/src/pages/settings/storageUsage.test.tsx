// Storage and retention (VM-1737): the "Now: …" line of each item, once per item under its first row.
import type { StorageUsage } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { usageHintPaths, usageHints, usageText } from './storageUsage.js';

const item = (over: Partial<StorageUsage['items'][number]>): StorageUsage['items'][number] => ({
  id: 'activity',
  settings: ['activity.retention_days'],
  bytes: null,
  count: null,
  noun: 'entry',
  note: null,
  ...over,
});

describe('usageText', () => {
  it('count with its noun, size and note; nothing known = no line', () => {
    expect(usageText(item({ count: 34012, bytes: 18 * 1024 ** 2 }))).toBe('Now: 34,012 entries · 18 MB');
    expect(usageText(item({ count: 1 }))).toBe('Now: 1 entry');
    expect(usageText(item({ noun: 'workshop', count: 3, note: '1 dormant, 0 archived' }))).toBe(
      'Now: 3 workshops · 1 dormant, 0 archived',
    );
    expect(usageText(item({ noun: 'backup', count: 0, bytes: 0 }))).toBe('Now: 0 backups · 0 B');
    expect(usageText(item({}))).toBeNull();
  });
});

describe('usageHintPaths', () => {
  it('one line per item under the first of its settings shown; a pattern takes its first key', () => {
    const usage: StorageUsage = {
      measured_at: null,
      items: [
        item({ id: 'history', settings: ['history.retention_days.*'], count: 5, noun: 'version' }),
        item({ id: 'backups', settings: ['backups.interval_hours', 'backups.keep'], count: 2, noun: 'backup' }),
        item({ id: 'trash', settings: ['trash.retention_days'], count: 0, noun: 'project' }),
      ],
    };
    const paths = ['history.retention_days.task', 'history.retention_days.project', 'backups.keep'];
    const at = usageHintPaths(usage, paths);
    expect([...at].map(([p, i]) => [p, i.id])).toEqual([
      ['history.retention_days.task', 'history'],
      ['backups.keep', 'backups'],
    ]);
    expect(Object.keys(usageHints(usage, paths))).toEqual(['history.retention_days.task', 'backups.keep']);
    expect(usageHints(undefined, paths)).toEqual({});
  });
});
