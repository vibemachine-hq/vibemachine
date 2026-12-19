// `vibem node show` platforms line (task VM-509): native, QEMU-emulated, none or unknown.
import { describe, expect, it } from 'vitest';
import { macosText, platformsText } from './nodes.js';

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

describe('vibem node show macos (task VM-2170)', () => {
  it("prints a Mac node's macOS, Xcode, SDKs and simulators", () => {
    const m = {
      version: '15.2',
      xcode: '16.2',
      xcode_build: '16C5032a',
      xcrun: true,
      sdks: ['iphoneos18.2', 'macosx15.2'],
      simulators: 12,
    };
    expect(macosText(m)).toBe(
      'macOS 15.2 · Xcode 16.2 (16C5032a) · xcrun · SDKs iphoneos18.2, macosx15.2 · 12 simulators',
    );
    expect(macosText({ ...m, xcode: null, xcode_build: null, sdks: [], simulators: null })).toBe(
      'macOS 15.2 · no Xcode · xcrun · SDKs none · ? simulators',
    );
  });
});
