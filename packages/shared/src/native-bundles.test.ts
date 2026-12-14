import { describe, expect, it } from 'vitest';
import {
  compareBundleVersions,
  nativeBundleName,
  parseNativeBundleName,
  pickNativeBundle,
  scanNativeBundles,
} from './native-bundles.js';

describe('native bundles (VM-590)', () => {
  it('parses bundle names', () => {
    expect(parseNativeBundleName('vibemachine-0.4.0+3ecb144f-linux-arm64.tar.gz')).toEqual({
      version: '0.4.0+3ecb144f',
      arch: 'arm64',
    });
    expect(parseNativeBundleName(nativeBundleName('1.0.0-rc1', 'amd64'))).toEqual({
      version: '1.0.0-rc1',
      arch: 'amd64',
    });
    expect(parseNativeBundleName('vibemachine-1.0.0-linux-arm64.tar.gz.sha256')).toBeNull();
    expect(parseNativeBundleName('../vibemachine-1.0.0-linux-arm64.tar.gz')).toBeNull();
    expect(parseNativeBundleName('vibemachine-1/0-linux-arm64.tar.gz')).toBeNull();
  });

  it('orders versions like semver; build metadata does not count', () => {
    const sorted = ['1.10.0', '1.2.0', '1.2.0-rc2', '1.2.0-rc10', '0.9', '1.2.0+abc', '2.0.0-it'].sort(
      compareBundleVersions,
    );
    expect(sorted).toEqual(['0.9', '1.2.0-rc10', '1.2.0-rc2', '1.2.0', '1.2.0+abc', '1.10.0', '2.0.0-it']);
    expect(compareBundleVersions('1.0.0-1', '1.0.0-alpha')).toBe(-1);
    expect(compareBundleVersions('1.0.0+a', '1.0.0+b')).toBe(0);
    // A later pre-release of the same day (VM-1949): after the day's first, before the next day's.
    const day = [
      '0.5.2-nightly.20261215',
      '0.5.2-nightly.20261214.10',
      '0.5.2-nightly.20261214',
      '0.5.2-nightly.20261214.9',
    ];
    expect(day.sort(compareBundleVersions)).toEqual([
      '0.5.2-nightly.20261214',
      '0.5.2-nightly.20261214.9',
      '0.5.2-nightly.20261214.10',
      '0.5.2-nightly.20261215',
    ]);
    expect(parseNativeBundleName('vibemachine-0.5.2-nightly.20261214.1-linux-arm64.tar.gz')).toMatchObject({
      version: '0.5.2-nightly.20261214.1',
      arch: 'arm64',
    });
  });

  it('scans a directory: only names with a valid .sha256, newest first (same version: newer file)', async () => {
    const files: Record<string, string> = {
      '/b/vibemachine-1.0.0+aaa-linux-arm64.tar.gz': 'x',
      '/b/vibemachine-1.0.0+aaa-linux-arm64.tar.gz.sha256': `${'a'.repeat(64)}  f\n`,
      '/b/vibemachine-1.0.0+bbb-linux-arm64.tar.gz': 'xx',
      '/b/vibemachine-1.0.0+bbb-linux-arm64.tar.gz.sha256': 'B'.repeat(64),
      '/b/vibemachine-0.9.0-linux-arm64.tar.gz': 'x',
      '/b/vibemachine-0.9.0-linux-arm64.tar.gz.sha256': 'nope',
    };
    const mtime: Record<string, number> = { aaa: 1000, bbb: 2000 };
    const list = await scanNativeBundles('/b', {
      list: async () => Object.keys(files).map((p) => p.slice(3)),
      stat: async (p) =>
        p in files ? { bytes: files[p]!.length, mtimeMs: mtime[/\+(\w+)-/.exec(p)?.[1] ?? ''] ?? 0 } : null,
      readText: async (p) => files[p] ?? null,
    });
    expect(list.map((b) => [b.version, b.sha256[0], b.bytes])).toEqual([
      ['1.0.0+bbb', 'b', 2],
      ['1.0.0+aaa', 'a', 1],
    ]);
  });

  it('picks: an asked version, else the preferred build, else the newest — of the arch only', () => {
    const t = (v: string, arch = 'arm64') => ({ version: v, arch, modified_at: '2026-12-01T00:00:00Z' });
    const items = [t('1.0.0'), t('1.1.0'), t('2.0.0', 'amd64')];
    expect(pickNativeBundle(items, { arch: 'arm64' }).bundle?.version).toBe('1.1.0');
    expect(pickNativeBundle(items, { arch: 'arm64', prefer: '1.0.0' })).toMatchObject({
      bundle: { version: '1.0.0' },
      why: "the master's own build 1.0.0",
    });
    expect(pickNativeBundle(items, { arch: 'arm64', prefer: '0.1.0' })).toMatchObject({
      bundle: { version: '1.1.0' },
      why: "the newest (none of the master's build 0.1.0)",
    });
    expect(pickNativeBundle(items, { arch: 'arm64', version: '1.0.0', prefer: '1.1.0' }).bundle?.version).toBe('1.0.0');
    expect(pickNativeBundle(items, { arch: 'arm64', version: '2.0.0' })).toEqual({
      bundle: null,
      why: 'no bundle of version 2.0.0 for linux/arm64; it has 1.1.0, 1.0.0',
    });
    expect(pickNativeBundle(items, { arch: 'riscv64' })).toEqual({ bundle: null, why: 'no bundle for linux/riscv64' });
  });
});
