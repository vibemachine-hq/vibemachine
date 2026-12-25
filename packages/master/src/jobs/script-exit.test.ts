import { MACHINE_FIX_JOB, MACHINE_INSPECT_JOB, MACHINE_UPDATE_JOB, type Job } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { isScriptExit } from './script-exit.js';

const job = (kind: string, status: Job['status'], result: unknown) => ({ kind, status, result }) as Job;

describe('isScriptExit: the machine console jobs (VM-3036)', () => {
  it.each([MACHINE_INSPECT_JOB, MACHINE_FIX_JOB, MACHINE_UPDATE_JOB])('%s', (kind) => {
    expect(isScriptExit(job(kind, 'failed', { exit_code: 5 }))).toBe(true);
    // Not an answer of the command: it never ran, was cut short, or the call itself failed.
    expect(isScriptExit(job(kind, 'failed', { exit_code: null, error: 'probe disconnected' }))).toBe(false);
    expect(isScriptExit(job(kind, 'failed', { exit_code: 124, timed_out: true }))).toBe(false);
    expect(isScriptExit(job(kind, 'failed', null))).toBe(false);
    expect(isScriptExit(job(kind, 'succeeded', { exit_code: 0 }))).toBe(false);
  });

  it('another job with an exit code is a failure', () => {
    expect(isScriptExit(job('node.exec', 'failed', { exit_code: 5 }))).toBe(false);
  });
});
