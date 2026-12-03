// The image entrypoint's heap sizing (tasks VM-592, VM-686): the V8 heap limit from the container's memory limit, and
// the container size it was sized for, exported for the agent's heartbeat.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ENTRYPOINT = join(import.meta.dirname, '..', '..', '..', 'images', 'vibemachine', 'entrypoint.sh');
let cgroup: string;

beforeEach(() => {
  cgroup = mkdtempSync(join(tmpdir(), 'vibem-cgroup-'));
});
afterEach(() => rmSync(cgroup, { recursive: true, force: true }));

/** NODE_OPTIONS and VIBEM_HEAP_SIZED_FOR_MB as the entrypoint hands them to the command. */
function start(limit: string | null, env: Record<string, string> = {}): { options: string; sizedFor: string } {
  if (limit !== null) writeFileSync(join(cgroup, 'memory.max'), `${limit}\n`);
  const out = execFileSync(
    'sh',
    [ENTRYPOINT, 'sh', '-c', 'printf "%s|%s" "${NODE_OPTIONS:-}" "${VIBEM_HEAP_SIZED_FOR_MB:-}"'],
    { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', VIBEM_CGROUP_ROOT: cgroup, ...env }, encoding: 'utf8' },
  );
  const [options = '', sizedFor = ''] = out.split('|');
  return { options, sizedFor };
}

describe('entrypoint heap sizing (VM-592, VM-686)', () => {
  it('sizes the heap from memory.max and exports the container size it used', () => {
    expect(start(String(512 * 1024 * 1024))).toEqual({
      options: '--max-old-space-size=384 --report-exclude-env',
      sizedFor: '512',
    });
    expect(start(String(1024 * 1024 * 1024))).toEqual({
      options: '--max-old-space-size=768 --report-exclude-env',
      sizedFor: '1024',
    });
  });

  it('a heap set by hand or no limit exports no container size', () => {
    expect(start(String(512 * 1024 * 1024), { VIBEM_HEAP_MB: '200' })).toEqual({
      options: '--max-old-space-size=200 --report-exclude-env',
      sizedFor: '',
    });
    expect(start('max')).toEqual({ options: '--report-exclude-env', sizedFor: '' });
    expect(start(String(512 * 1024 * 1024), { NODE_OPTIONS: '--max-old-space-size=300' })).toEqual({
      options: '--max-old-space-size=300 --report-exclude-env',
      sizedFor: '',
    });
  });
});
