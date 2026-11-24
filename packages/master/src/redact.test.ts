import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';
import { REDACTED, Redactor, redactUrl } from './redact.js';

describe('Redactor', () => {
  it('redacts secret keys, patterns and registered values without mutating input', () => {
    const r = new Redactor();
    r.addSecret('hunter2-vault-value');
    const input = {
      password: 'p@ss',
      nested: { api_key: 'abc', note: 'uses hunter2-vault-value here', list: ['sk-ant-api03-abcdefghijkl'] },
      headers: { authorization: 'Bearer abcdefghijk' },
      text: 'curl -H "Authorization: Bearer abcdefghijk"',
      count: 3,
      empty_token: '',
    };
    const out = r.redact(input);
    expect(out).toEqual({
      password: REDACTED,
      nested: { api_key: REDACTED, note: `uses ${REDACTED} here`, list: [REDACTED] },
      headers: { authorization: REDACTED },
      text: `curl -H "Authorization: Bearer ${REDACTED}"`,
      count: 3,
      empty_token: '',
    });
    expect(input.password).toBe('p@ss');
  });

  it('handles cycles and errors', () => {
    const r = new Redactor();
    const a: Record<string, unknown> = { token: 'x1234' };
    a.self = a;
    const out = r.redact(a);
    expect(out.token).toBe(REDACTED);
    expect(out.self).toBe(out);
    const err = r.redact(new Error('failed with ghp_abcdefghijklmnopqrstuvwxyz'));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe(`failed with ${REDACTED}`);
  });
});

describe('createLogger', () => {
  it('writes redacted JSON lines', () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const redactor = new Redactor();
    redactor.addSecret('s3cr3t-value');
    const log = createLogger({ level: 'info', redactor, destination });
    log.info({ password: 'pw', user: 'owner' }, 'login with s3cr3t-value');
    log.debug('hidden');
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(rec).toMatchObject({
      password: REDACTED,
      user: 'owner',
      msg: `login with ${REDACTED}`,
      svc: 'vibem-master',
    });
    expect(lines[0]).not.toContain('s3cr3t-value');
  });
});

describe('redactUrl', () => {
  it('redacts secret query parameters and keeps the rest', () => {
    expect(redactUrl('/api/v1/events?topics=task&token=abc123&since_seq=4')).toBe(
      `/api/v1/events?topics=task&token=${REDACTED}&since_seq=4`,
    );
    expect(redactUrl('/x?Access_Token=a&api-key=b&github_token=c&q=d')).toBe(
      `/x?Access_Token=${REDACTED}&api-key=${REDACTED}&github_token=${REDACTED}&q=d`,
    );
  });

  it('leaves URLs without a query or with flags untouched', () => {
    expect(redactUrl('/api/v1/health')).toBe('/api/v1/health');
    expect(redactUrl('/x?flag&a=1')).toBe('/x?flag&a=1');
    expect(redactUrl('/x?%E0%A4%A=1')).toBe('/x?%E0%A4%A=1');
  });
});
