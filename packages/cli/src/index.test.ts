import { describe, expect, it } from 'vitest';
import { main } from './index.js';
import { VERSION } from '@vibem/shared';
import { fakeIO } from '../test/io.js';

describe('cli smoke', () => {
  it('prints the version', async () => {
    const io = fakeIO();
    expect(await main(['--version'], io)).toBe(0);
    // From sources there is no build stamp (VM-533); the bundle carries `<version>+<short sha>`.
    expect(io.stdout).toEqual([`${VERSION}+unknown`]);
  });

  it('prints the overview, and fails with usage on unknown input', async () => {
    const io = fakeIO();
    expect(await main([], io)).toBe(0);
    expect(io.stdout[0]).toContain('usage: vibem');
    expect(io.stdout.some((l) => l.includes('status'))).toBe(true);
    const bad = fakeIO();
    expect(await main(['bogus'], bad)).toBe(2);
    expect(bad.stderr[0]).toContain('unknown command bogus');
  });

  it('reports unknown options with the usage line', async () => {
    const io = fakeIO();
    expect(await main(['status', '--bogus'], io)).toBe(2);
    expect(io.stderr[0]).toMatch(/Unknown option '--bogus'/);
    expect(io.stderr[1]).toBe('usage: vibem status [options]');
    const help = fakeIO();
    expect(await main(['status', '--help'], help)).toBe(0);
    expect(help.stdout.join('\n')).toContain('--json');
  });
});
