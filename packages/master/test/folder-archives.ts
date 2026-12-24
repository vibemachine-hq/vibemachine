/** Builds .tar.gz and .zip archives entry by entry, also ones no packer would write (VM-2833). */
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';

export interface ArchiveEntry {
  path: string;
  data?: string | Buffer;
  /** Target of a symbolic link. */
  link?: string;
  /** Target of a hard link (tar only). */
  hard?: string;
  mode?: number;
  /** The unpacked size the archive claims (zip only; default the real one). */
  claims?: number;
}

const bytes = (e: ArchiveEntry) => Buffer.from(e.data ?? '');

function tarBlock(path: string, type: string, size: number, mode: number, link = ''): Buffer {
  const h = Buffer.alloc(512);
  h.write(path, 0, 100);
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(link, 157, 100);
  h.write('ustar\x0000', 257, 'latin1');
  const sum = h.reduce((n, b) => n + b, 0);
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

const padded = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);

export function tarGz(entries: readonly ArchiveEntry[]): Buffer {
  const out: Buffer[] = [];
  for (const e of entries) {
    if (Buffer.byteLength(e.path) > 100) {
      const record = ` path=${e.path}\n`;
      let n = Buffer.byteLength(record);
      while (String(n).length + Buffer.byteLength(record) !== n) n = String(n).length + Buffer.byteLength(record);
      const pax = Buffer.from(`${n}${record}`);
      out.push(tarBlock('pax', 'x', pax.length, 0o644), padded(pax));
    }
    const type = e.link !== undefined ? '2' : e.hard !== undefined ? '1' : e.path.endsWith('/') ? '5' : '0';
    const data = type === '0' ? bytes(e) : Buffer.alloc(0);
    out.push(tarBlock(e.path, type, data.length, e.mode ?? 0o644, e.link ?? e.hard), padded(data));
  }
  return gzipSync(Buffer.concat([...out, Buffer.alloc(1024)]));
}

export function zip(entries: readonly ArchiveEntry[]): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const e of entries) {
    const name = Buffer.from(e.path);
    const data = e.link !== undefined ? Buffer.from(e.link) : bytes(e);
    const packed = deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(e.claims ?? data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, name, packed]);
    const tail = Buffer.alloc(14);
    const type = e.link !== undefined ? 0o120000 : e.path.endsWith('/') ? 0o040000 : 0o100000;
    tail.writeUInt32LE(((type | (e.mode ?? 0o644)) << 16) >>> 0, 6);
    tail.writeUInt32LE(at, 10);
    directory.push(Buffer.from('PK\x01\x02\x14\x03', 'latin1'), common, tail, name);
    files.push(local);
    at += local.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...files, dir, end]);
}
