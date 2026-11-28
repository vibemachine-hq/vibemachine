// The internal CA's certificates (task 260): parsed and verified by node:crypto and accepted by a real TLS handshake.
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { certFingerprint, createCa, issueCert, pemToDer } from './x509.js';

describe('x509 (task 260)', () => {
  it('a self-signed CA and a server certificate it signs', () => {
    const ca = createCa('VibeMachine master CA');
    const caCert = new X509Certificate(ca.cert);
    expect(caCert.ca).toBe(true);
    expect(caCert.subject).toBe('CN=VibeMachine master CA');
    expect(caCert.verify(caCert.publicKey)).toBe(true);
    const server = issueCert({
      cn: 'vibem-master',
      dns: ['pi.local', 'localhost'],
      ips: ['10.0.1.140', '127.0.0.1', '::1'],
      serverAuth: true,
      days: 365,
      issuer: ca,
    });
    const x = new X509Certificate(server.cert);
    expect(x.ca).toBe(false);
    expect(x.issuer).toBe('CN=VibeMachine master CA');
    expect(x.verify(caCert.publicKey)).toBe(true);
    expect(x.checkIssued(caCert)).toBe(true);
    expect(x.checkHost('pi.local')).toBe('pi.local');
    expect(x.checkIP('10.0.1.140')).toBe('10.0.1.140');
    expect(x.checkIP('::1')).toBe('::1');
    expect(x.checkIP('10.0.0.1')).toBeUndefined();
    expect(x.subjectAltName).toBe(
      'DNS:pi.local, DNS:localhost, IP Address:10.0.1.140, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1',
    );
    expect(x.keyUsage).toEqual(['1.3.6.1.5.5.7.3.1']);
    const days = (Date.parse(x.validTo) - Date.parse(x.validFrom)) / 86_400_000;
    expect(Math.round(days)).toBe(365);
    expect(certFingerprint(ca.cert)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(pemToDer(ca.cert).equals(Buffer.from(caCert.raw))).toBe(true);
  });

  it('dates after 2049 use GeneralizedTime', () => {
    const c = issueCert({ cn: 'late', notBefore: new Date('2049-12-31T00:00:00Z'), days: 2 });
    expect(new X509Certificate(c.cert).validTo).toMatch(/2050/);
  });

  it('Node TLS accepts the server certificate against the pinned CA and rejects another CA', async () => {
    const ca = createCa('Test CA');
    const other = createCa('Other CA');
    const server = issueCert({ cn: 'srv', ips: ['127.0.0.1'], serverAuth: true, days: 30, issuer: ca });
    const srv = createServer({ key: server.key, cert: server.cert }, (s) => s.end('hello'));
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const port = (srv.address() as { port: number }).port;
    const talk = (caPem: string) =>
      new Promise<string>((resolve, reject) => {
        const s = connect({ host: '127.0.0.1', port, ca: caPem }, () => {
          let data = '';
          s.on('data', (d: Buffer) => (data += d.toString()));
          s.on('end', () => resolve(data));
        });
        s.on('error', reject);
      });
    try {
      expect(await talk(ca.cert)).toBe('hello');
      await expect(talk(other.cert)).rejects.toThrow(/certificate|signature/i);
    } finally {
      srv.close();
    }
  });
});
