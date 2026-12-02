// `vibem node show` platforms line (task VM-509): native, QEMU-emulated, none or unknown.
import { describe, expect, it } from 'vitest';
import { platformsText } from './nodes.js';

describe('vibem node show platforms (task VM-509)', () => {
  const at = '2026-12-02T19:00:00.000Z';
  it('lists native and emulated platforms, or says there is no emulation and why', () => {
    expect(
      platformsText({ checked_at: at, native: 'linux/arm64', emulated: ['linux/amd64'], source: 'binfmt', note: null }),
    ).toBe(`linux/arm64 (native), linux/amd64 (QEMU) · checked ${at}`);
    expect(
      platformsText({
        checked_at: at,
        native: 'linux/amd64',
        emulated: [],
        source: 'host-inspect',
        note: 'no QEMU binfmt entries: foreign-architecture containers do not run',
      }),
    ).toBe(
      `linux/amd64 (native) · no emulation: no QEMU binfmt entries: foreign-architecture containers do not run · checked ${at}`,
    );
    expect(
      platformsText({ checked_at: at, native: 'linux/amd64', emulated: [], source: 'unknown', note: 'no Docker' }),
    ).toContain('linux/amd64 (native) · emulation unknown: no Docker');
  });
});
