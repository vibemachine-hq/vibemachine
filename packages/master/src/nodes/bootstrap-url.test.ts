// The bootstrap line's address (task VM-201): never loopback when the master knows a better one.
import { describe, expect, it } from 'vitest';
import { bootstrapUrl, isLoopbackHost } from './bootstrap-url.js';

describe('bootstrapUrl', () => {
  it('uses the address the owner reached the master by when it is not loopback', () => {
    expect(
      bootstrapUrl({ requestHost: '10.0.1.140:3200', runMasterUrl: 'http://10.0.1.9:3100', listenPort: 3100 }),
    ).toEqual({
      origin: 'http://10.0.1.140:3200',
      warning: null,
    });
    expect(bootstrapUrl({ requestHost: 'vibem.example.com', listenPort: 3100 }).origin).toBe(
      'http://vibem.example.com',
    );
    expect(bootstrapUrl({ requestHost: '[2001:db8::5]:3100', listenPort: 3100 }).origin).toBe(
      'http://[2001:db8::5]:3100',
    );
  });

  it('a loopback CLI gets VIBEM_RUN_MASTER_URL with its published port (prod: 3200 → 3100), with a note', () => {
    const r = bootstrapUrl({
      requestHost: '127.0.0.1:3100',
      runMasterUrl: 'http://10.0.1.140:3200',
      certHosts: ['localhost', '127.0.0.1', '172.18.0.2'],
      listenPort: 3100,
    });
    expect(r.origin).toBe('http://10.0.1.140:3200');
    expect(r.warning).toMatch(/VIBEM_RUN_MASTER_URL \(10\.0\.1\.140\)/);
  });

  it('skips a docker-bridge VIBEM_RUN_MASTER_URL for VIBEM_PUBLIC_HOSTS on its port', () => {
    const r = bootstrapUrl({
      requestHost: 'localhost:3100',
      runMasterUrl: 'http://172.17.0.1:3200',
      publicHosts: ['localhost', '192.0.2.7', 'vibem.lan'],
      listenPort: 3100,
    });
    expect(r.origin).toBe('http://192.0.2.7:3200');
    expect(r.warning).toMatch(/192\.0\.2\.7 from VIBEM_PUBLIC_HOSTS on port 3200/);
    // A bridge address the owner named in VIBEM_PUBLIC_HOSTS is taken as meant.
    expect(
      bootstrapUrl({
        requestHost: '127.0.0.1:3100',
        runMasterUrl: 'http://172.20.0.1:3100',
        publicHosts: ['172.20.0.1'],
        listenPort: 3100,
      }).origin,
    ).toBe('http://172.20.0.1:3100');
  });

  it('falls back to a LAN address of the certificate, preferring it over container-internal ones', () => {
    const r = bootstrapUrl({
      requestHost: '127.0.0.1:3100',
      certHosts: ['vibem-master', 'localhost', '127.0.0.1', '::1', '172.18.0.2', '10.0.1.140'],
      listenPort: 3100,
    });
    expect(r.origin).toBe('http://10.0.1.140:3100');
    expect(r.warning).toMatch(/10\.0\.1\.140, an address of the master's host/);
    const internal = bootstrapUrl({ requestHost: '127.0.0.1:3100', certHosts: ['172.18.0.2'], listenPort: 3100 });
    expect(internal.origin).toBe('http://172.18.0.2:3100');
    expect(internal.warning).toMatch(/container-internal/);
  });

  it('only loopback known: keeps it and says another machine cannot use it', () => {
    const r = bootstrapUrl({ requestHost: '127.0.0.1:3100', certHosts: ['localhost', '127.0.0.1'], listenPort: 3100 });
    expect(r.origin).toBe('http://127.0.0.1:3100');
    expect(r.warning).toMatch(/^Only a loopback address/);
    expect(bootstrapUrl({ listenPort: 3105 }).origin).toBe('http://127.0.0.1:3105');
  });

  it('through a proxy: any address of the master before the proxy’s name, that one on the master’s port (VM-2465)', () => {
    const via = { requestHost: 'vibem.example.com', viaProxy: true, listenPort: 3100 };
    const known = bootstrapUrl({ ...via, publicHosts: ['vibem.example.com', '192.0.2.7'] });
    expect(known.origin).toBe('http://192.0.2.7:3100');
    expect(known.warning).toMatch(/through the proxy vibem\.example\.com/);
    // VIBEM_RUN_MASTER_URL that is the proxy itself is no way around it.
    const same = bootstrapUrl({ ...via, runMasterUrl: 'https://vibem.example.com' });
    expect(same.origin).toBe('http://vibem.example.com:3100');
    expect(same.warning).toMatch(/uses vibem\.example\.com on port 3100/);
    expect(bootstrapUrl({ ...via, requestHost: 'vibem.example.com:8443' }).origin).toBe(
      'http://vibem.example.com:3100',
    );
  });

  it('isLoopbackHost', () => {
    for (const h of [
      'localhost',
      '127.0.0.1',
      '127.1.2.3',
      '[::1]',
      '::1',
      'app.localhost',
      '0.0.0.0',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
    ])
      expect([h, isLoopbackHost(h)]).toEqual([h, true]);
    for (const h of ['10.0.1.140', 'vibem.lan', '192.0.2.1', '2001:db8::1'])
      expect([h, isLoopbackHost(h)]).toEqual([h, false]);
  });
});
