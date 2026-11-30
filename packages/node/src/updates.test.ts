// Pending OS updates (task VM-37): the read-only check script, its parser and the 6-hourly checker.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  containerUpdateRunner,
  parseUpdateOutput,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_SCRIPT,
  UpdateChecker,
} from './updates.js';

const AT = '2026-11-30T12:00:00.000Z';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('parseUpdateOutput (task VM-37)', () => {
  it('apt: packages, versions, security suites and the reboot marker', () => {
    const out = [
      '@reboot yes',
      '@manager apt',
      'Listing...',
      'bash/stable-security 5.2.15-2+b8 arm64 [upgradable from: 5.2.15-2+b7]',
      'docker-ce/bookworm 5:28.5.2-1~debian.12~bookworm arm64 [upgradable from: 5:28.5.1-1~debian.12~bookworm]',
      'tzdata/stable-updates 2025b-0+deb12u2 all [upgradable from: 2025b-0+deb12u1]',
    ].join('\n');
    expect(parseUpdateOutput(out, 'host', AT)).toEqual({
      checked_at: AT,
      manager: 'apt',
      source: 'host',
      count: 3,
      security: 1,
      packages: [
        { name: 'bash', from: '5.2.15-2+b7', to: '5.2.15-2+b8' },
        { name: 'docker-ce', from: '5:28.5.1-1~debian.12~bookworm', to: '5:28.5.2-1~debian.12~bookworm' },
        { name: 'tzdata', from: '2025b-0+deb12u1', to: '2025b-0+deb12u2' },
      ],
      reboot_required: true,
    });
  });

  it('dnf and apk; a container cannot read them; no manager = nothing', () => {
    const dnf = parseUpdateOutput('@manager dnf\n\nkernel.x86_64   6.11.4-301.fc41   updates\n', 'host', AT);
    expect(dnf).toMatchObject({
      manager: 'dnf',
      count: 1,
      packages: [{ name: 'kernel', from: null, to: '6.11.4-301.fc41' }],
    });
    expect(dnf.reboot_required).toBeNull();
    const apk = parseUpdateOutput('@manager apk\nInstalled: Available:\nbusybox-1.36.1-r28 < 1.36.1-r29', 'host', AT);
    expect(apk.packages).toEqual([{ name: 'busybox', from: '1.36.1-r28', to: '1.36.1-r29' }]);
    const unsupported = parseUpdateOutput(
      '@manager dnf\n@unsupported dnf hosts are not read from a container',
      'container',
      AT,
    );
    expect(unsupported).toMatchObject({ manager: 'dnf', count: 0, error: 'dnf hosts are not read from a container' });
    expect(parseUpdateOutput('', 'host', AT)).toMatchObject({ manager: null, count: 0, reboot_required: null });
  });

  it('keeps at most 200 packages but counts all', () => {
    const lines = Array.from({ length: 250 }, (_, i) => `p${i}/stable 2 arm64 [upgradable from: 1]`);
    const r = parseUpdateOutput(`@manager apt\n${lines.join('\n')}`, 'host', AT);
    expect(r.count).toBe(250);
    expect(r.packages).toHaveLength(200);
  });
});

describe('the check script (task VM-37)', () => {
  it('reads a Debian root read-only: reboot marker and the package manager, never fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'vibem-updates-'));
    dirs.push(root);
    mkdirSync(join(root, 'var/lib/dpkg'), { recursive: true });
    mkdirSync(join(root, 'var/run'), { recursive: true });
    writeFileSync(join(root, 'var/lib/dpkg/status'), '');
    const run = () => execFileSync('sh', ['-c', UPDATE_SCRIPT, 'sh', root], { encoding: 'utf8' });
    expect(run()).toMatch(/^@reboot no$/m);
    writeFileSync(join(root, 'var/run/reboot-required'), '*** System restart required ***\n');
    expect(run()).toMatch(/^@reboot yes$/m);
    // A root without any package manager reports none.
    const empty = mkdtempSync(join(tmpdir(), 'vibem-updates-'));
    dirs.push(empty);
    expect(execFileSync('sh', ['-c', UPDATE_SCRIPT, 'sh', empty], { encoding: 'utf8' })).toBe('');
  });
});

describe('UpdateChecker (task VM-37)', () => {
  it('checks on the host at most every 6 h; a containerised node goes through the container runner', async () => {
    let now = Date.parse(AT);
    const calls: string[] = [];
    const checker = new UpdateChecker({
      containerised: false,
      onHost: (script) => {
        calls.push(script);
        return Promise.resolve('@manager apt\nvim/stable 2 arm64 [upgradable from: 1]');
      },
      now: () => now,
    });
    expect(checker.current()).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(checker.current()).toMatchObject({ source: 'host', count: 1 });
    now += UPDATE_CHECK_INTERVAL_MS - 1;
    checker.current();
    expect(calls).toHaveLength(1);
    now += 1;
    checker.current();
    expect(calls).toHaveLength(2);
    const blind = new UpdateChecker({ containerised: true });
    await blind.check();
    expect(blind.current()).toMatchObject({ source: 'unavailable', error: expect.stringContaining('without Docker') });
    const failing = new UpdateChecker({ containerised: false, onHost: () => Promise.reject(new Error('boom')) });
    await failing.check();
    expect(failing.current()).toMatchObject({ source: 'unavailable', error: 'the check failed: boom' });
  });

  it('the container runner: read-only host mount, no network, memory cap, output collected', async () => {
    const runtime = new FakeRuntime();
    runtime.script({ output: ['@manager apt', 'vim/stable 2 arm64 [upgradable from: 1]'], exitCode: 0 });
    const out = await containerUpdateRunner(runtime, 'vibemachine-run:latest')(UPDATE_SCRIPT);
    expect(out).toBe('@manager apt\nvim/stable 2 arm64 [upgradable from: 1]');
    const spec = runtime.started[0]!;
    expect(spec).toMatchObject({
      image: 'vibemachine-run:latest',
      argv: ['sh', '-c', UPDATE_SCRIPT, 'sh', '/host'],
      mounts: [{ source: '/', target: '/host', readonly: true }],
      network: 'none',
      limits: { memoryMb: 128 },
    });
    expect(spec.user).toBeUndefined();
  });
});
