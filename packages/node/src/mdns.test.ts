// Looking for test devices by mDNS (VM-3128): real UDP against a responder on the loopback, hostile answers, and what
// is remembered between rounds.
import { createSocket, type Socket } from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { Answers, browseNetwork, decodeAnswer, encodeQuery, lanAddresses, networkBrowser } from './mdns.js';

const name = (labels: string[]) =>
  Buffer.concat([
    ...labels.map((l) => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l)])),
    Buffer.from([0]),
  ]);
const record = (labels: string[], type: number, data: Buffer) => {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(1, 2);
  head.writeUInt32BE(120, 4);
  head.writeUInt16BE(data.length, 8);
  return Buffer.concat([name(labels), head, data]);
};
const answer = (...records: Buffer[]) => {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0x8400, 2);
  head.writeUInt16BE(records.length, 6);
  return Buffer.concat([head, ...records]);
};
const srv = (labels: string[], port: number, target: string[]) => {
  const p = Buffer.alloc(6);
  p.writeUInt16BE(port, 4);
  return record(labels, 33, Buffer.concat([p, name(target)]));
};
const txt = (labels: string[], ...entries: string[]) =>
  record(
    labels,
    16,
    Buffer.concat(entries.map((e) => Buffer.concat([Buffer.from([Buffer.byteLength(e)]), Buffer.from(e)]))),
  );
const a = (labels: string[], ip: string) => record(labels, 1, Buffer.from(ip.split('.').map(Number)));

const TLS = ['_adb-tls-connect', '_tcp', 'local'];
const SSH = ['_ssh', '_tcp', 'local'];
const PHONE = ['adb-R5CT10-aB3dE9', ...TLS];
const BOARD = ['lab.board', ...SSH];

const found = (...packets: { from: string; msg: Buffer }[]) => {
  const answers = new Answers();
  for (const p of packets) answers.add(decodeAnswer(p.msg), p.from);
  return answers.findings();
};

let socket: Socket | undefined;
afterEach(() => {
  socket?.close();
  socket = undefined;
});

describe('mDNS (VM-3128)', () => {
  it('asks over UDP, asks again for what an answer left out, and leaves out its own address', async () => {
    const asked: Buffer[] = [];
    const responder = (socket = createSocket('udp4'));
    responder.on('message', (msg, from) => {
      asked.push(msg);
      const reply =
        asked.length === 1
          ? answer(record(TLS, 12, name(PHONE)))
          : answer(
              srv(PHONE, 37123, ['phone', 'local']),
              txt(PHONE, 'v=1', 'name=Pixel 7'),
              a(['phone', 'local'], '192.0.2.30'),
            );
      responder.send(reply, from.port, from.address);
    });
    await new Promise<void>((resolve) => responder.bind(0, '127.0.0.1', resolve));
    const at = { addresses: ['127.0.0.1'], group: '127.0.0.1', port: responder.address().port, waitMs: 400 };
    expect(await browseNetwork(at)).toEqual([
      { service: 'adb_tls', host: '192.0.2.30', port: 37123, instance: 'adb-R5CT10-aB3dE9', name: 'Pixel 7' },
    ]);
    expect(asked[0]!.includes('_adb-tls-connect')).toBe(true);
    expect(asked[1]!.includes('adb-R5CT10-aB3dE9')).toBe(true);
    expect(await browseNetwork({ ...at, addresses: [] })).toEqual([]);
  });

  it('takes the address the answer came from, unless the records name another one', () => {
    const ptr = record(SSH, 12, name(BOARD));
    const port = srv(BOARD, 22, ['board', 'local']);
    const board = { service: 'ssh', port: 22, instance: 'lab.board', name: 'lab.board' };
    expect(found({ from: '192.0.2.20', msg: answer(ptr, port) })).toEqual([{ ...board, host: '192.0.2.20' }]);
    const both = answer(ptr, port, a(['board', 'local'], '198.51.100.1'), a(['board', 'local'], '192.0.2.20'));
    expect(found({ from: '192.0.2.20', msg: both })).toMatchObject([{ host: '192.0.2.20' }]);
    expect(found({ from: '192.0.2.1', msg: answer(ptr, port, a(['BOARD', 'local'], '192.0.2.20')) })).toMatchObject([
      { host: '192.0.2.20' },
    ]);
  });

  it('hostile answers: cut, looping, too long, other services, control characters', () => {
    const good = answer(record(TLS, 12, name(PHONE)), srv(PHONE, 1, ['x', 'local']));
    for (let i = 0; i < good.length; i++) expect(() => decodeAnswer(good.subarray(0, i))).not.toThrow();
    const loop = Buffer.concat([answer(), Buffer.from([0xc0, 12, 0, 12, 0, 1])]);
    loop.writeUInt16BE(1, 6);
    expect(decodeAnswer(loop)).toEqual([]);
    expect(decodeAnswer(encodeQuery([{ name: TLS, type: 12 }]))).toEqual([]);
    const printer = ['printer', '_ipp', '_tcp', 'local'];
    const other = answer(record(['_ipp', '_tcp', 'local'], 12, name(printer)), srv(printer, 631, ['p', 'local']));
    expect(found({ from: '192.0.2.9', msg: other })).toEqual([]);
    const evil = ['a\u001b[31m\nb\u202e', ...SSH];
    const msg = answer(record(SSH, 12, name(evil)), srv(evil, 22, ['x', 'local']));
    expect(found({ from: '192.0.2.9', msg })).toMatchObject([{ name: 'a [31m b' }]);
  });

  it('asks on real networks only', () => {
    const v4 = (address: string, internal = false) => [{ family: 'IPv4', address, internal }];
    const all = {
      lo: v4('127.0.0.1', true),
      wlan0: v4('192.0.2.5'),
      docker0: v4('172.17.0.1'),
      'br-1f': v4('172.18.0.1'),
    };
    expect(lanAddresses(all as never)).toEqual(['192.0.2.5']);
  });

  it('keeps a device over missed rounds, for three minutes; a new port replaces the old one', async () => {
    let now = 0;
    const phone = { service: 'adb_tls' as const, host: '192.0.2.30', port: 1, instance: 'adb-A-bcdefg', name: 'A' };
    let round = [phone];
    const browse = networkBrowser(
      () => Promise.resolve(round),
      () => now,
    );
    await browse();
    round = [{ ...phone, port: 2 }];
    now = 60_000;
    expect(await browse()).toEqual(round);
    round = [];
    now = 230_000;
    expect(await browse()).toMatchObject([{ port: 2 }]);
    now = 240_000;
    expect(await browse()).toEqual([]);
  });
});
