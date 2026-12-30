/**
 * Whose certificate an APK carries: the sha256 of each signer's certificate, as `apksigner verify --print-certs` prints it. Read from the
 * APK Signing Block (signature scheme v3, else v2), else from the PKCS #7 files of v1. The signatures themselves are
 * not checked: this names the signer, it does not vouch for the file.
 */
import { createHash, X509Certificate } from 'node:crypto';
import { zipSmallContent, type ZipEntry } from '@vibem/shared/archive';
import type { FactSource } from './source.js';

const MAGIC = 'APK Sig Block 42';
const SCHEME_V2 = 0x7109871a;
const SCHEME_V3 = 0xf05368c0;
const BLOCK_MAX = 16 * 1024 * 1024;
const SIGNATURE_FILE_MAX = 1024 * 1024;
const SIGNERS_MAX = 10;

/** sha256 of a certificate; throws when it is none. */
function fingerprint(der: Buffer): string {
  return createHash('sha256').update(new X509Certificate(der).raw).digest('hex');
}

/** Items with a u32 length in front. */
function* prefixed(b: Buffer): Generator<Buffer> {
  for (let at = 0; at < b.length;) {
    const length = b.readUInt32LE(at);
    if (at + 4 + length > b.length) throw new Error('a signature item is cut off');
    yield b.subarray(at + 4, at + 4 + length);
    at += 4 + length;
  }
}
const first = (b: Buffer): Buffer => {
  for (const item of prefixed(b)) return item;
  throw new Error('a signature item is missing');
};

/** Schemes v2 and v3 begin alike: signers, each with signed data of digests and then certificates, its own first. */
function schemeSigners(value: Buffer): string[] {
  const out: string[] = [];
  for (const signer of prefixed(first(value))) {
    if (out.length >= SIGNERS_MAX) break;
    const [, certificates] = prefixed(first(signer));
    if (certificates) out.push(fingerprint(first(certificates)));
  }
  return out;
}

async function blockSigners(file: FactSource, directoryAt: number): Promise<string[]> {
  if (directoryAt < 32) return [];
  const footer = await file.bytes(directoryAt - 24, 24);
  if (footer.toString('latin1', 8, 24) !== MAGIC) return [];
  const size = Number(footer.readBigUInt64LE(0));
  if (size < 24 || size > BLOCK_MAX || size + 8 > directoryAt) throw new Error('the signing block is out of range');
  const pairs = await file.bytes(directoryAt - size, size - 24);
  const schemes = new Map<number, Buffer>();
  for (let at = 0; at + 12 <= pairs.length;) {
    const length = Number(pairs.readBigUInt64LE(at));
    if (length < 4 || at + 8 + length > pairs.length) throw new Error('the signing block is cut off');
    schemes.set(pairs.readUInt32LE(at + 8), pairs.subarray(at + 12, at + 8 + length));
    at += 8 + length;
  }
  const value = schemes.get(SCHEME_V3) ?? schemes.get(SCHEME_V2);
  return value ? schemeSigners(value) : [];
}

interface Der {
  tag: number;
  /** With tag and length. */
  whole: Buffer;
  body: Buffer;
}

/** The DER values side by side in `b`. */
function der(b: Buffer): Der[] {
  const out: Der[] = [];
  for (let at = 0; at < b.length;) {
    const start = at;
    const tag = b.readUInt8(at++);
    let length = b.readUInt8(at++);
    if (length & 0x80) {
      const n = length & 0x7f;
      if (n < 1 || n > 4) throw new Error('a length that is not DER');
      length = b.readUIntBE(at, n);
      at += n;
    }
    if (at + length > b.length) throw new Error('a DER value is cut off');
    out.push({ tag, whole: b.subarray(start, at + length), body: b.subarray(at, at + length) });
    at += length;
  }
  return out;
}
const inside = (d: Der | undefined): Der[] => {
  if (!d) throw new Error('a signature file without its parts');
  return der(d.body);
};

/** The certificate a PKCS #7 signature file names as its signer's (it may carry the whole chain). */
function pkcs7Signer(b: Buffer): string | null {
  const [, content] = inside(der(b)[0]);
  const signed = inside(inside(content)[0]);
  const certificates = signed.find((d) => d.tag === 0xa0);
  const signerInfo = inside(signed.at(-1))[0];
  const [issuer, serial] = inside(inside(signerInfo)[1]);
  for (const cert of inside(certificates)) {
    const tbs = inside(inside(cert)[0]).filter((d) => d.tag !== 0xa0);
    if (serial && issuer && tbs[0]?.whole.equals(serial.whole) && tbs[2]?.whole.equals(issuer.whole)) {
      return fingerprint(cert.whole);
    }
  }
  return null;
}

export async function apkSigners(
  file: FactSource,
  directoryAt: number,
  signatureFiles: readonly ZipEntry[],
): Promise<string[]> {
  const out = await blockSigners(file, directoryAt);
  if (out.length > 0) return out;
  for (const e of signatureFiles.slice(0, SIGNERS_MAX)) {
    const signer = pkcs7Signer(await zipSmallContent(file, e, SIGNATURE_FILE_MAX));
    if (signer) out.push(signer);
  }
  return out;
}
