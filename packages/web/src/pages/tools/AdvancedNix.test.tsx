// Settings › Tools › Advanced (Nix): what the Update dialog says while there is no version diff (VM-2662).
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import { checkState } from './AdvancedNix.js';

const job = (status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled', error: string | null = null) => ({
  status,
  error,
});

describe('nixpkgs update check (task VM-2662)', () => {
  it('waits only while the job is on its way', () => {
    for (const j of [undefined, job('queued'), job('running')])
      expect(checkState(j, null)).toMatchObject({ failed: false, again: null });
  });

  it('says how it ended and offers a new check', () => {
    expect(checkState(job('cancelled'), null)).toEqual({
      text: 'The update check was cancelled.',
      failed: true,
      again: 'check',
    });
    expect(checkState(job('failed', 'no node with Nix'), null).text).toBe('The update check failed: no node with Nix');
    expect(checkState(job('succeeded'), null)).toMatchObject({ failed: true, again: 'check' });
  });

  it('says that the state could not be read; an ended job says more than a failed read', () => {
    const err = new ApiError(500, 'internal', 'boom');
    for (const j of [undefined, job('running')])
      expect(checkState(j, err)).toMatchObject({
        text: expect.stringMatching(/could not be read: .*boom/i),
        again: 'read',
      });
    expect(checkState(job('cancelled'), err).again).toBe('check');
  });
});
