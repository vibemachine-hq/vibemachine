/**
 * The few values of an APK's `AndroidManifest.xml` a build shows. The file is Android's binary XML: chunks of
 * `type u16, header size u16, size u32`; strings in a pool, attributes named by resource ids. Everything is read
 * within the buffer: an offset outside it throws, and every step moves forward.
 */
const XML = 0x0003;
const STRING_POOL = 0x0001;
const RESOURCE_MAP = 0x0180;
const START_ELEMENT = 0x0102;
const UTF8_FLAG = 1 << 8;

const VERSION_CODE = 0x0101021b;
const VERSION_NAME = 0x0101021c;
const MIN_SDK = 0x0101020c;
const VERSION_CODE_MAJOR = 0x01010576;

const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;

export interface AndroidManifest {
  package: string | null;
  versionName: string | null;
  versionCode: number | null;
  minSdk: number | null;
}

/** Whether these are the first bytes of a binary manifest (a library's is plain text). */
export const isBinaryXml = (b: Buffer): boolean => b.length >= 8 && b.readUInt16LE(0) === XML;

/** String `n` of the pool chunk at `pool`; null for "no string". */
function poolString(b: Buffer, pool: number, n: number): string | null {
  if (n === 0xffffffff || pool < 0) return null;
  if (n >= b.readUInt32LE(pool + 8)) throw new Error('a string outside the pool');
  const utf8 = (b.readUInt32LE(pool + 16) & UTF8_FLAG) !== 0;
  let at = pool + b.readUInt32LE(pool + 20) + b.readUInt32LE(pool + b.readUInt16LE(pool + 2) + n * 4);
  if (utf8) {
    // Its length in characters, then in bytes: one byte each, two when the high bit is set.
    at += b.readUInt8(at) & 0x80 ? 2 : 1;
    let length = b.readUInt8(at++);
    if (length & 0x80) length = ((length & 0x7f) << 8) | b.readUInt8(at++);
    return b.toString('utf8', at, at + length);
  }
  let length = b.readUInt16LE(at);
  at += 2;
  if (length & 0x8000) {
    length = ((length & 0x7fff) << 16) | b.readUInt16LE(at);
    at += 2;
  }
  return b.toString('utf16le', at, at + length * 2);
}

export function readAndroidManifest(b: Buffer): AndroidManifest {
  if (!isBinaryXml(b)) throw new Error('not a binary manifest');
  const out: AndroidManifest = { package: null, versionName: null, versionCode: null, minSdk: null };
  let pool = -1;
  let map = { at: 0, count: 0 };
  let major = 0;
  for (let at = b.readUInt16LE(2); at + 8 <= b.length;) {
    const type = b.readUInt16LE(at);
    const header = b.readUInt16LE(at + 2);
    const size = b.readUInt32LE(at + 4);
    if (size < 8 || header > size) throw new Error('a damaged chunk');
    if (type === STRING_POOL && pool < 0) pool = at;
    else if (type === RESOURCE_MAP) map = { at: at + header, count: (size - header) >>> 2 };
    else if (type === START_ELEMENT) {
      const ext = at + header;
      const element = poolString(b, pool, b.readUInt32LE(ext + 4));
      if (element === 'manifest' || element === 'uses-sdk') {
        const first = ext + b.readUInt16LE(ext + 8);
        const step = b.readUInt16LE(ext + 10);
        const count = b.readUInt16LE(ext + 12);
        if (step < 20) throw new Error('a damaged attribute');
        for (let i = 0; i < count; i++) {
          const a = first + i * step;
          const name = b.readUInt32LE(a + 4);
          const id = name < map.count ? b.readUInt32LE(map.at + name * 4) : 0;
          const kind = b.readUInt8(a + 15);
          const data = b.readUInt32LE(a + 16);
          const number = kind === TYPE_INT_DEC || kind === TYPE_INT_HEX ? data : null;
          // A value kept in the resources (`@string/version`) stays unknown.
          const text = kind === TYPE_STRING ? poolString(b, pool, data) : null;
          if (element === 'uses-sdk') {
            if (id === MIN_SDK) out.minSdk = number;
          } else if (id === VERSION_CODE) out.versionCode = number;
          else if (id === VERSION_CODE_MAJOR) major = number ?? 0;
          else if (id === VERSION_NAME) out.versionName = text;
          else if (id === 0 && poolString(b, pool, name) === 'package') out.package = text;
        }
        if (element === 'uses-sdk') break;
      }
    }
    at += size;
  }
  if (out.versionCode !== null && major > 0) {
    const long = major * 2 ** 32 + out.versionCode;
    out.versionCode = Number.isSafeInteger(long) ? long : null;
  }
  return out;
}
