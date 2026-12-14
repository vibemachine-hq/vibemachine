// The Storage and retention rows' "Now:" line (VM-1737).
import { describe, expect, it } from 'vitest';
import { storageUseLine } from './StorageUse.js';

describe('storageUseLine (VM-1737)', () => {
  it('count and size, an estimate as about, nothing known as null', () => {
    expect(
      storageUseLine({
        what: 'activity log entries',
        one: 'activity log entry',
        count: 12480,
        bytes: 34 * 1024 ** 2,
        approx: false,
      }),
    ).toBe('Now: 12,480 activity log entries · 34 MB');
    expect(storageUseLine({ what: 'task versions', one: 'task version', count: 3, bytes: 2048, approx: true })).toBe(
      'Now: 3 task versions · about 2 KB',
    );
    expect(
      storageUseLine({ what: 'deleted projects', one: 'deleted project', count: 0, bytes: null, approx: false }),
    ).toBe('Now: no deleted projects');
    expect(storageUseLine({ what: 'backups', one: 'backup', count: 1, bytes: 5 * 1024 ** 2, approx: false })).toBe(
      'Now: 1 backup · 5 MB',
    );
    expect(storageUseLine({ what: 'backups', one: 'backup', count: 0, bytes: 0, approx: false })).toBe(
      'Now: no backups',
    );
    expect(
      storageUseLine({ what: 'transcript files', one: 'transcript file', count: null, bytes: null, approx: false }),
    ).toBeNull();
  });
});
