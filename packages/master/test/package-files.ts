/**
 * Small package files for the facts of builds (VM-3141): a binary Android manifest, an APK with a signing block, a
 * Debian package. `fixtures/builds/signer.der` is a throwaway certificate (its key is not kept) and
 * `v1-signature.p7` a PKCS #7 signature by it that also carries a second certificate, before the signer's.
 */
import { readFileSync } from 'node:fs';
import { zip, type ArchiveEntry } from './folder-archives.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/builds/${name}`, import.meta.url));
export const SIGNER_CERT = fixture('signer.der');
export const V1_SIGNATURE = fixture('v1-signature.p7');
/** `openssl x509 -fingerprint -sha256` of the certificate. */
export const SIGNER_SHA256 = 'a759f629ff319797ca1b8605abe8f653fcb839925084ba2e5b62df49dccbfb66';

const u16 = (n: number) => Buffer.from(Uint16Array.of(n).buffer);
const u32 = (n: number) => Buffer.from(Uint32Array.of(n).buffer);
const u64 = (n: number) => Buffer.from(BigUint64Array.of(BigInt(n)).buffer);
const chunk = (type: number, header: Buffer, body: Buffer) =>
  Buffer.concat([u16(type), u16(8 + header.length), u32(8 + header.length + body.length), header, body]);

const RESOURCES = { versionCode: 0x0101021b, versionName: 0x0101021c, minSdkVersion: 0x0101020c };

export interface ManifestValues {
  package: string;
  versionCode: number;
  /** null: a reference to the resources instead of a text. */
  versionName: string | null;
  minSdk: number;
}

/** `AndroidManifest.xml` as aapt writes it, with its strings in UTF-8 or UTF-16. */
export function binaryManifest(v: ManifestValues, encoding: 'utf8' | 'utf16le' = 'utf16le'): Buffer {
  const names = Object.keys(RESOURCES);
  const strings = [...names, 'manifest', 'uses-sdk', 'package', v.package, v.versionName ?? ''];
  const encoded = strings.map((s) =>
    encoding === 'utf8'
      ? Buffer.concat([Buffer.from([s.length, Buffer.byteLength(s)]), Buffer.from(s), Buffer.alloc(1)])
      : Buffer.concat([u16(s.length), Buffer.from(s, 'utf16le'), u16(0)]),
  );
  let at = 0;
  const offsets = encoded.map((b) => {
    at += b.length;
    return u32(at - b.length);
  });
  const data = Buffer.concat(encoded);
  const pool = chunk(
    0x0001,
    Buffer.concat([
      u32(strings.length),
      u32(0),
      u32(encoding === 'utf8' ? 1 << 8 : 0),
      u32(28 + strings.length * 4),
      u32(0),
    ]),
    Buffer.concat([...offsets, data, Buffer.alloc((4 - (data.length % 4)) % 4)]),
  );
  const index = (s: string) => strings.indexOf(s);
  const attribute = (name: string, type: number, value: number) =>
    Buffer.concat([u32(0xffffffff), u32(index(name)), u32(0xffffffff), u16(8), Buffer.from([0, type]), u32(value)]);
  const element = (name: string, attributes: Buffer[]) =>
    chunk(
      0x0102,
      Buffer.concat([u32(1), u32(0xffffffff)]),
      Buffer.concat([
        ...[u32(0xffffffff), u32(index(name)), u16(20), u16(20), u16(attributes.length), u16(0), u16(0), u16(0)],
        ...attributes,
      ]),
    );
  return chunk(
    0x0003,
    Buffer.alloc(0),
    Buffer.concat([
      pool,
      chunk(0x0180, Buffer.alloc(0), Buffer.concat(Object.values(RESOURCES).map((id) => u32(id)))),
      element('manifest', [
        attribute('versionCode', 0x10, v.versionCode),
        v.versionName === null
          ? attribute('versionName', 0x01, 0x7f010001)
          : attribute('versionName', 0x03, strings.length - 1),
        attribute('package', 0x03, strings.length - 2),
      ]),
      element('uses-sdk', [attribute('minSdkVersion', 0x10, v.minSdk)]),
    ]),
  );
}

const prefixed = (...parts: Buffer[]) => {
  const all = Buffer.concat(parts);
  return Buffer.concat([u32(all.length), all]);
};

/** Puts an APK Signing Block (scheme v2 by default) with the certificate before the zip's directory. */
export function signApk(apk: Buffer, scheme = 0x7109871a, cert: Buffer = SIGNER_CERT): Buffer {
  const directory = apk.readUInt32LE(apk.length - 6);
  const signed = prefixed(prefixed(), prefixed(prefixed(cert)));
  const value = prefixed(prefixed(signed));
  const pair = Buffer.concat([u64(value.length + 4), u32(scheme), value]);
  const size = u64(pair.length + 24);
  const block = Buffer.concat([size, pair, size, Buffer.from('APK Sig Block 42')]);
  const out = Buffer.concat([apk.subarray(0, directory), block, apk.subarray(directory)]);
  out.writeUInt32LE(directory + block.length, out.length - 6);
  return out;
}

export const DEMO: ManifestValues = {
  package: 'com.example.demo',
  versionCode: 1042,
  versionName: '1.4.2',
  minSdk: 24,
};

export const demoApk = (more: ArchiveEntry[] = [], manifest = binaryManifest(DEMO)): Buffer =>
  zip([
    { path: 'AndroidManifest.xml', data: manifest },
    { path: 'lib/arm64-v8a/libdemo.so', data: 'x' },
    { path: 'lib/x86_64/libdemo.so', data: 'x' },
    ...more,
  ]);

/** A Debian package (`ar`) with the given members. */
export function deb(members: readonly { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [Buffer.from('!<arch>\n')];
  for (const { name, data } of [{ name: 'debian-binary', data: Buffer.from('2.0\n') }, ...members]) {
    const head = `${name.padEnd(16)}${'0'.padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}${'100644'.padEnd(8)}`;
    parts.push(Buffer.from(`${head}${String(data.length).padEnd(10)}\`\n`), data, Buffer.alloc(data.length % 2, '\n'));
  }
  return Buffer.concat(parts);
}
