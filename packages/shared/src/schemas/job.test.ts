import { describe, expect, it } from 'vitest';
import { JOB_KINDS, JobKind, jobFailedItems, JobListQuery } from './job.js';

describe('jobFailedItems (VM-3076)', () => {
  it('names what a succeeded job could not do', () => {
    const result = {
      removed: [],
      failed: [
        { kind: 'image', name: 'shop-run:1', target: 'sha256:1', error: 'in use' },
        { repository: 'a/b', digest: 'sha256:2', error: 'denied' },
      ],
    };
    expect(jobFailedItems({ status: 'succeeded', result })).toEqual([
      { name: 'image shop-run:1', error: 'in use' },
      { name: 'a/b@sha256:2', error: 'denied' },
    ]);
    // A failed job says it itself; counts and other shapes are not items.
    expect(jobFailedItems({ status: 'failed', result })).toEqual([]);
    for (const other of [null, {}, { failed: 3 }, { failed: ['x', null] }]) {
      expect(jobFailedItems({ status: 'succeeded', result: other })).toEqual([]);
    }
  });
});

describe('JobKind (VM-284)', () => {
  it.each([...JOB_KINDS, 'node.image_build', 'docker.prune', 'a', 'a.b.c_1'])('accepts %s', (kind) => {
    expect(JobKind.safeParse(kind).success).toBe(true);
  });

  it.each(['', 'Image', '1gc', '.prune', 'docker.', 'docker..prune', 'docker.1prune', 'mcp-install', 'a'.repeat(41)])(
    'rejects %j',
    (kind) => {
      expect(JobKind.safeParse(kind).success).toBe(false);
    },
  );

  it('the list query takes dotted kinds', () => {
    expect(JobListQuery.safeParse({ kind: 'node.image_build' }).success).toBe(true);
    expect(JobListQuery.safeParse({ kind: 'docker.prune' }).success).toBe(true);
  });
});
