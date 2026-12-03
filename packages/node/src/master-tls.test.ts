import { describe, expect, it } from 'vitest';
import { cachedCertNames, readProxyBase, sanNames, type ReadProxyBaseInput } from './master-tls.js';

const CA = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

describe('git to the read proxy over TLS (task VM-580)', () => {
  const input = (o: Partial<ReadProxyBaseInput> = {}): ReadProxyBaseInput => ({
    masterUrl: 'https://master.lan:3200',
    ca: CA,
    restricted: false,
    host: false,
    certNames: () => Promise.resolve(['localhost', 'vibem-master', '10.0.1.5']),
    resolve: (h) => Promise.resolve(h === 'master.lan' ? '10.0.1.5' : null),
    ...o,
  });

  it('parses the SAN list of a certificate', () => {
    expect(sanNames('DNS:localhost, DNS:vibem-master, IP Address:10.0.1.5')).toEqual([
      'localhost',
      'vibem-master',
      '10.0.1.5',
    ]);
    expect(sanNames(undefined)).toEqual([]);
  });

  it('full runs: vibem-master on the master port, mapped to the address the node resolves', async () => {
    expect(await readProxyBase(input())).toEqual({
      base: 'https://vibem-master:3200',
      tls: { extraHost: 'vibem-master:10.0.1.5' },
    });
    // An IP literal needs no lookup; no port = the TLS default; a base path stays.
    expect(
      await readProxyBase(input({ masterUrl: 'https://10.0.1.7/vibem/', resolve: () => Promise.reject() })),
    ).toEqual({ base: 'https://vibem-master:443/vibem', tls: { extraHost: 'vibem-master:10.0.1.7' } });
  });

  it('restricted runs: vibem-master is the egress sidecar, on its master forward port', async () => {
    expect(await readProxyBase(input({ restricted: true }))).toEqual({ base: 'https://vibem-master:3100', tls: {} });
  });

  it('stays on the plain port of the same master where TLS cannot work, saying why', async () => {
    // A plain-HTTP master or one without the CA: as it is.
    expect(await readProxyBase(input({ masterUrl: 'http://master.lan:3200' }))).toEqual({
      base: 'http://master.lan:3200',
    });
    expect(await readProxyBase(input({ ca: undefined }))).toEqual({ base: 'https://master.lan:3200' });
    const cases: [Partial<ReadProxyBaseInput>, RegExp][] = [
      [{ host: true }, /host runtime/],
      [{ certNames: () => Promise.resolve(['localhost']) }, /lacks vibem-master/],
      [{ certNames: () => Promise.reject(new Error('ECONNREFUSED')) }, /could not be read \(ECONNREFUSED\)/],
      [{ resolve: () => Promise.resolve(null) }, /does not resolve/],
      [{ resolve: () => Promise.resolve('127.0.0.1') }, /loopback/],
    ];
    for (const [o, why] of cases) {
      const res = await readProxyBase(input(o));
      expect(res.base).toBe('http://master.lan:3200');
      expect(res.tls).toBeUndefined();
      expect(res.plainBecause).toMatch(why);
    }
  });

  it('caches the certificate names, but not a failure', async () => {
    let now = 0;
    let calls = 0;
    let fail = true;
    const names = cachedCertNames(
      () => {
        calls++;
        return fail ? Promise.reject(new Error('down')) : Promise.resolve(['vibem-master']);
      },
      1000,
      () => now,
    );
    await expect(names()).rejects.toThrow('down');
    fail = false;
    expect(await names()).toEqual(['vibem-master']);
    expect(await names()).toEqual(['vibem-master']);
    expect(calls).toBe(2);
    now = 2000;
    await names();
    expect(calls).toBe(3);
  });
});
