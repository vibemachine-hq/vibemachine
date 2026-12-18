// macOS and Xcode facts of a Mac node (VM-2167): parsed from fake command output, cached.
import { describe, expect, it } from 'vitest';
import { cachedMacos, countSimulators, parseSdks, parseXcodeVersion, probeMacos, type MacExec } from './macos.js';

const SDKS = `iOS SDKs:
\tiOS 18.2                      \t-sdk iphoneos18.2

iOS Simulator SDKs:
\tSimulator - iOS 18.2          \t-sdk iphonesimulator18.2

macOS SDKs:
\tmacOS 15.2                    \t-sdk macosx15.2
`;
const SIMS = `== Devices ==
-- iOS 18.2 --
    iPhone 16 Pro (5D2C6E1A-1111-4E6B-9C55-0A1B2C3D4E5F) (Shutdown)
    iPad Air 11-inch (M2) (7A1B2C3D-2222-4E6B-9C55-0A1B2C3D4E5F) (Booted)
-- Unavailable: com.apple.CoreSimulator.SimRuntime.iOS-17-0 --
`;

const exec =
  (out: Record<string, string>): MacExec =>
  (cmd, args) => {
    const key = [cmd, ...args].join(' ');
    return key in out ? Promise.resolve(out[key]!) : Promise.reject(new Error(`ENOENT ${key}`));
  };

describe('macOS facts (VM-2167)', () => {
  it('parses xcodebuild, the SDKs and the simulators', () => {
    expect(parseXcodeVersion('Xcode 16.2\nBuild version 16C5032a\n')).toEqual({ version: '16.2', build: '16C5032a' });
    expect(parseXcodeVersion('')).toEqual({ version: null, build: null });
    expect(parseSdks(SDKS)).toEqual(['iphoneos18.2', 'iphonesimulator18.2', 'macosx15.2']);
    expect(countSimulators(SIMS)).toBe(2);
  });

  it('probes a Mac with Xcode; the Command Line Tools alone have no SDK list or simulators', async () => {
    const full = {
      'sw_vers -productVersion': '15.2\n',
      'xcodebuild -version': 'Xcode 16.2\nBuild version 16C5032a\n',
      'xcrun --version': 'xcrun version 70.\n',
      'xcodebuild -showsdks': SDKS,
      'xcrun simctl list devices available': SIMS,
    };
    expect(await probeMacos(exec(full))).toEqual({
      version: '15.2',
      xcode: '16.2',
      xcode_build: '16C5032a',
      xcrun: true,
      sdks: ['iphoneos18.2', 'iphonesimulator18.2', 'macosx15.2'],
      simulators: 2,
    });
    expect(await probeMacos(exec({ 'sw_vers -productVersion': '14.7\n', 'xcrun --version': 'x' }))).toEqual({
      version: '14.7',
      xcode: null,
      xcode_build: null,
      xcrun: true,
      sdks: [],
      simulators: null,
    });
  });

  it('asks again only after its interval', async () => {
    let calls = 0;
    let t = 0;
    const counting: MacExec = (cmd, args) => {
      if (cmd === 'sw_vers') calls++;
      return exec({ 'sw_vers -productVersion': `15.${calls}` })(cmd, args, 0);
    };
    const get = cachedMacos(counting, { everyMs: 1000, now: () => t });
    expect((await get())?.version).toBe('15.1');
    t = 500;
    expect((await get())?.version).toBe('15.1');
    t = 1500;
    await get();
    await new Promise((r) => setTimeout(r, 10));
    expect((await get())?.version).toBe('15.2');
    expect(calls).toBe(2);
  });
});
