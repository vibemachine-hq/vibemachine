// Facts of build files (VM-3141). The parsers were also compared with keytool, dpkg-deb and F-Droid's index on real
// packages; here small synthetic files cover each format and what a damaged or hostile one may do.
import { gunzipSync, gzipSync, zstdCompressSync } from 'node:zlib';
import type { ArtifactStore } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { tarGz, zip } from '../../../test/folder-archives.js';
import {
  binaryManifest,
  deb,
  DEMO,
  demoApk,
  SIGNER_SHA256,
  signApk,
  V1_SIGNATURE,
} from '../../../test/package-files.js';
import { readFacts } from './index.js';

/** A store holding one file; `reads` lists the ranges asked for. */
function store(data: Buffer, ranges = true) {
  const reads: number[] = [];
  const s = {
    capabilities: { maxBytes: 1e9, ranges },
    get: (_ref: string, range?: { start: number; end: number }) => {
      const part = range ? data.subarray(range.start, range.end + 1) : data;
      reads.push(part.length);
      return Promise.resolve(
        (async function* () {
          for (let at = 0; at < part.length; at += 65_536) yield part.subarray(at, at + 65_536);
        })(),
      );
    },
  } as unknown as ArtifactStore;
  return { s, reads };
}
const facts = (data: Buffer, ranges = true) => readFacts(store(data, ranges).s, { store_ref: 'x', size: data.length });
const why = async (data: Buffer): Promise<string> => {
  let error: unknown = 'no error';
  expect(await readFacts(store(data).s, { store_ref: 'x', size: data.length }, (e) => (error = e))).toBeNull();
  return String(error);
};

/** `xz` of a tar with the control file below. */
const XZ_CONTROL =
  '/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4Cf/AJxdABcLyOfZ5dHD1ZV9QtvcDlxs1FkS8hVsQe48TazNSrmZ7Vpwh4lnjnmdiNZmmoDLky3bbYw6NtwB0tC28OOCh3GvA+tj7elxorkepzXpXX51D3w5UkJL1Brwpoxsm/AaLal5tZ1LOcUkukHqxWtGty2LvgS44mvkj/2ysrwHL3lO2++4ILLzcP3qsyMvUUf/q3DZf0RB7BHJbaNQAABCX/4Qtu6I/QABuAGAUAAA/vRJibHEZ/sCAAAAAARZWg==';
const DEMO_FACTS = {
  format: 'apk',
  name: 'com.example.demo',
  version: '1.4.2',
  version_code: 1042,
  min_sdk: 24,
  abis: ['arm64-v8a', 'x86_64'],
};
const PYTHON = 'Metadata-Version: 2.1\nName: demo-lib\nVersion: 2.0\nRequires-Python: >=3.9\n\nVersion: 9\n';
const PYTHON_FACTS = { name: 'demo-lib', version: '2.0', requires: 'python >=3.9' };

describe('APK', () => {
  it.each([
    ['v2', 0x7109871a],
    ['v3', 0xf05368c0],
  ])('names package, version, version code and the %s signer', async (_n, scheme) => {
    const apk = signApk(demoApk(), scheme);
    expect(await facts(apk)).toEqual({ ...DEMO_FACTS, signers: [SIGNER_SHA256] });
    expect(await facts(apk, false)).toEqual({ ...DEMO_FACTS, signers: [SIGNER_SHA256] });
  });

  it('takes the certificate of the signer from a v1 signature that carries a chain', async () => {
    const apk = demoApk([{ path: 'META-INF/CERT.EC', data: V1_SIGNATURE }]);
    expect((await facts(apk))?.signers).toEqual([SIGNER_SHA256]);
  });

  it('reads UTF-8 strings and leaves a version kept in the resources open', async () => {
    const manifest = binaryManifest({ ...DEMO, versionName: null }, 'utf8');
    expect(await facts(demoApk([], manifest))).toMatchObject({
      name: 'com.example.demo',
      version: null,
      version_code: 1042,
      signers: [],
    });
  });

  it('keeps name and version when the signature is damaged', async () => {
    const damaged = signApk(demoApk(), undefined, Buffer.from('not a certificate'));
    expect(await facts(damaged)).toEqual({ ...DEMO_FACTS, signers: [] });
  });

  it('reads only the parts it needs of a large file', async () => {
    const big = signApk(demoApk([{ path: 'assets/big', data: Buffer.from(Array.from({ length: 2e6 }, Math.random)) }]));
    const { s, reads } = store(big);
    expect(await readFacts(s, { store_ref: 'x', size: big.length })).toMatchObject(DEMO_FACTS);
    expect(reads.reduce((a, b) => a + b)).toBeLessThan(150_000);
  });
});

describe('other formats', () => {
  it('reads an npm tarball, a wheel and an sdist', async () => {
    const pkg = JSON.stringify({ name: '@scope/demo', version: '3.1.0', engines: { node: '>=18' } });
    expect(await facts(tarGz([{ path: 'package/a.js' }, { path: 'package/package.json', data: pkg }]))).toEqual({
      format: 'npm',
      name: '@scope/demo',
      version: '3.1.0',
      requires: 'node >=18',
    });
    const wheel = zip([
      { path: 'demo_lib-2.0.dist-info/METADATA', data: PYTHON },
      { path: 'demo_lib-2.0.dist-info/WHEEL', data: 'Wheel-Version: 1.0\nTag: cp311-cp311-linux_x86_64\n' },
    ]);
    expect(await facts(wheel)).toEqual({ format: 'wheel', ...PYTHON_FACTS, architecture: 'linux_x86_64' });
    const sdist = tarGz([{ path: 'demo-lib-2.0/setup.py' }, { path: 'demo-lib-2.0/PKG-INFO', data: PYTHON }]);
    expect(await facts(sdist)).toEqual({ format: 'sdist', ...PYTHON_FACTS });
  });

  it('reads a Debian package in each compression', async () => {
    const control = 'Package: demo\nVersion: 1.0-1\nArchitecture: arm64\nDescription: a\n Version: 9\n';
    const tar = gunzipSync(tarGz([{ path: './control', data: control }]));
    const members = [
      { name: 'control.tar', data: tar },
      { name: 'control.tar.gz', data: gzipSync(tar) },
      { name: 'control.tar.zst', data: zstdCompressSync(tar) },
      { name: 'control.tar.xz/', data: Buffer.from(XZ_CONTROL, 'base64') },
    ];
    for (const m of members) {
      expect(await facts(deb([m])), m.name).toEqual({
        format: 'deb',
        name: 'demo',
        version: '1.0-1',
        architecture: 'arm64',
      });
    }
  });

  it('has no facts for other files', async () => {
    for (const data of [
      Buffer.alloc(0),
      Buffer.from('PK'),
      Buffer.from('plain text'),
      zip([{ path: 'readme.txt', data: 'x' }]),
      // An Android library: its manifest is plain text.
      zip([{ path: 'AndroidManifest.xml', data: '<manifest package="a"/>' }]),
      tarGz([{ path: 'src/package.json', data: '{"name":"no-package"}' }]),
    ]) {
      expect(await why(data)).toBe('no error');
    }
  });
});

describe('damaged and hostile files', () => {
  it('never throws, wherever a file is cut off or changed', async () => {
    const files = [
      signApk(demoApk()),
      demoApk([{ path: 'META-INF/CERT.EC', data: V1_SIGNATURE }]),
      tarGz([{ path: 'package/package.json', data: '{"name":"a","version":"1"}' }]),
      deb([{ name: 'control.tar.xz', data: Buffer.from(XZ_CONTROL, 'base64') }]),
    ];
    for (const file of files) {
      const step = Math.max(1, Math.floor(file.length / 60));
      for (let at = 0; at < file.length; at += step) {
        await facts(file.subarray(0, at));
        const changed = Buffer.from(file);
        changed.fill(0xff, at, Math.min(at + 4, file.length));
        await facts(changed);
      }
    }
  });

  it('refuses what unpacks to too much', async () => {
    const bomb = Buffer.alloc(5 * 1024 * 1024);
    expect(await why(zip([{ path: 'AndroidManifest.xml', data: bomb }]))).toMatch(/too large/);
    // A size that lies.
    expect(await why(zip([{ path: 'AndroidManifest.xml', data: bomb, claims: 100 }]))).not.toBe('no error');
    expect(await why(tarGz([{ path: 'package/package.json', data: bomb }]))).toMatch(/too large/);
    expect(await why(deb([{ name: 'control.tar.gz', data: gzipSync(Buffer.alloc(9 * 1024 * 1024)) }]))).toMatch(
      /larger than/,
    );
  });

  it('stops a manifest that does not move forward', async () => {
    const manifest = binaryManifest(DEMO);
    manifest.writeUInt32LE(0, 12);
    expect(await why(demoApk([], manifest))).toMatch(/damaged chunk/);
  });
});
