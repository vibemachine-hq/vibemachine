// Container platforms of a node (task VM-509): binfmt_misc entries → native + QEMU-emulated platforms.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProbeExecResult } from '@vibem/shared';
import {
  BINFMT_INSPECT_SCRIPT,
  cachedPlatforms,
  nativePlatform,
  parseBinfmtInspect,
  platformsFromBinfmt,
  probePlatforms,
} from './platforms.js';

// What Debian's qemu-user-binfmt (trixie) and qemu-user-static (bookworm) register.
const X86 = 'enabled\ninterpreter /usr/libexec/qemu-binfmt/x86_64-binfmt-P\nflags: POCF\noffset 0\n';
const ARM64 = 'enabled\ninterpreter /usr/libexec/qemu-binfmt/aarch64-binfmt-P\nflags: POCF\noffset 0\n';
const RISCV_NO_F = 'enabled\ninterpreter /usr/bin/qemu-riscv64\nflags: OC\noffset 0\n';

const result = (r: Partial<ProbeExecResult>): ProbeExecResult => ({
  ok: true,
  exit_code: 0,
  signal: null,
  timed_out: false,
  stdout: '',
  stderr: '',
  truncated: false,
  error: null,
  ...r,
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function binfmtDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-binfmt-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

describe('node container platforms (task VM-509)', () => {
  it('maps the node arch to its native Docker platform', () => {
    expect(nativePlatform('arm64')).toBe('linux/arm64');
    expect(nativePlatform('x64')).toBe('linux/amd64');
    expect(nativePlatform('arm')).toBe('linux/arm/v7');
  });

  it('counts enabled QEMU entries with the F flag, skips the native one, names the ones without F', () => {
    const r = platformsFromBinfmt(
      'enabled',
      [
        { name: 'qemu-x86_64', text: X86 },
        { name: 'qemu-aarch64', text: ARM64 },
        { name: 'qemu-riscv64', text: RISCV_NO_F },
        { name: 'qemu-s390x', text: 'disabled\nflags: F\n' },
        { name: 'python3.11', text: 'enabled\ninterpreter /usr/bin/python3.11\nflags: \n' },
      ],
      'linux/arm64',
    );
    expect(r.emulated).toEqual(['linux/amd64']);
    expect(r.note).toContain('qemu-riscv64 registered without the F flag');
  });

  it('recognises entries by their interpreter (tonistiigi/binfmt and qemu-user-static names)', () => {
    const r = platformsFromBinfmt(
      'enabled',
      [{ name: 'x86-64', text: 'enabled\ninterpreter /usr/bin/qemu-x86_64-static\nflags: F\n' }],
      'linux/arm64',
    );
    expect(r).toEqual({ emulated: ['linux/amd64'], note: null });
  });

  it('says so when there is no emulation or binfmt is disabled', () => {
    expect(platformsFromBinfmt('enabled', [], 'linux/amd64')).toEqual({
      emulated: [],
      note: 'no QEMU binfmt entries: foreign-architecture containers do not run',
    });
    expect(platformsFromBinfmt('disabled', [{ name: 'qemu-x86_64', text: X86 }], 'linux/arm64').emulated).toEqual([]);
  });

  it("reads the node's own binfmt_misc directory first", async () => {
    const dir = binfmtDir({ status: 'enabled\n', register: '', 'qemu-x86_64': X86, 'qemu-aarch64': ARM64 });
    const inspectHost = vi.fn();
    const p = await probePlatforms({ binfmtDir: dir, arch: 'arm64', inspectHost, now: () => 0 });
    expect(p).toEqual({
      checked_at: '1970-01-01T00:00:00.000Z',
      native: 'linux/arm64',
      emulated: ['linux/amd64'],
      source: 'binfmt',
      note: null,
    });
    expect(inspectHost).not.toHaveBeenCalled();
  });

  it("a node in a container (no binfmt_misc of its own) reads the host's through a host inspection", async () => {
    const missing = join(tmpdir(), 'vibem-binfmt-missing-dir');
    const stdout = `status enabled\n== qemu-x86_64\n${X86}== qemu-aarch64\n${ARM64}`;
    const inspectHost = vi.fn(async () => result({ stdout }));
    const p = await probePlatforms({ binfmtDir: missing, arch: 'arm64', inspectHost });
    expect(inspectHost).toHaveBeenCalledWith({ command: { script: BINFMT_INSPECT_SCRIPT }, timeout_s: 30 });
    expect(p).toMatchObject({ native: 'linux/arm64', emulated: ['linux/amd64'], source: 'host-inspect', note: null });

    const none = await probePlatforms({
      binfmtDir: missing,
      arch: 'amd64',
      inspectHost: async () => result({ stdout: 'nobinfmt\n' }),
    });
    expect(none).toMatchObject({ emulated: [], source: 'host-inspect' });
    expect(none.note).toContain('not mounted on the host');

    const failed = await probePlatforms({
      binfmtDir: missing,
      arch: 'amd64',
      inspectHost: async () =>
        result({ ok: false, exit_code: null, error: 'the inspection container was not created' }),
    });
    expect(failed).toMatchObject({ emulated: [], source: 'unknown' });
    expect(failed.note).toContain('host not inspected: the inspection container was not created');

    const bare = await probePlatforms({ binfmtDir: missing, arch: 'amd64' });
    expect(bare).toMatchObject({ native: 'linux/amd64', emulated: [], source: 'unknown' });
  });

  it('parses the inspection output; the inspection script prints the status first', () => {
    expect(parseBinfmtInspect('nobinfmt\n')).toBeNull();
    expect(parseBinfmtInspect('')).toBeNull();
    expect(parseBinfmtInspect(`status enabled\n== qemu-x86_64\n${X86}`)).toEqual({
      status: 'enabled',
      entries: [{ name: 'qemu-x86_64', text: X86 }],
    });
    expect(BINFMT_INSPECT_SCRIPT).toContain('/host/proc/sys/fs/binfmt_misc');
  });

  it('caches the answer and re-probes after the interval', async () => {
    let now = 0;
    let calls = 0;
    const get = cachedPlatforms({
      binfmtDir: join(tmpdir(), 'vibem-binfmt-missing-dir'),
      arch: 'arm64',
      now: () => now,
      everyMs: 1000,
      inspectHost: async () => {
        calls++;
        return result({ stdout: `status enabled\n== qemu-x86_64\n${X86}` });
      },
    });
    expect((await get())?.emulated).toEqual(['linux/amd64']);
    now = 500;
    await get();
    expect(calls).toBe(1);
    now = 1500;
    await get();
    // The re-probe runs in the background (reads the binfmt dir first): a fixed 10 ms lost under the full suite (VM-713).
    await vi.waitFor(() => expect(calls).toBe(2));
  });
});
