import { describe, expect, it } from 'vitest';
import { JOB_KINDS, JobKind, JobListQuery } from './job.js';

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
