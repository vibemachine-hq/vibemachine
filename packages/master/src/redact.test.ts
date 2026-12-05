import { Writable } from 'node:stream';
import { ConfigValidationError } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';
import { REDACTED, Redactor, redactUrl } from './redact.js';

// Built at runtime so the source holds no token-shaped literal (GitHub push protection, VM-59).
const FAKE_GH_TOKEN = `ghp_${'abcdefghijklmnopqrstuvwxyz0123456789'}`;

describe('Redactor', () => {
  it('redacts VibeMachine (join) tokens without a word boundary before them: JSON-escaped, URL-encoded (task VM-181)', () => {
    const r = new Redactor();
    const t = `vbm_${'Ab3_-'.repeat(9)}`;
    for (const s of [`VIBEM_JOIN='${t}'`, JSON.stringify(`token:\n${t}`), `join%3D${t}`, `x_${t}`, `\\n${t}\\n`]) {
      expect(r.redactString(s), s).not.toContain(t);
      expect(r.redactString(s)).toContain(REDACTED);
    }
    expect(r.redactString(JSON.stringify(`key:\nsk-ant-api03-abcdefghijkl`))).not.toContain('sk-ant-api03');
  });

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

  it('redacts JWTs, PEM keys, 40-hex provider tokens, URL passwords and *_TOKEN= assignments (task 240)', () => {
    const r = new Redactor();
    // Fake values with the real shapes (never real credentials).
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJlLWZha2UtMTIz';
    const hex = 'a'.repeat(8) + '0123456789abcdef0123456789abcdef';
    const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----';
    const out = r.redactString(
      [
        `access ${jwt} end`,
        `key: ${pem} after`,
        `Authorization: token ${hex}`,
        `{"token": "${hex}"}`,
        `token=${hex}`,
        'clone https://vibem:s3cr3t-pass@gitea.lan/o/r.git',
        'GITEA_ADMIN_TOKEN=abcdefgh12345678 next',
        `commit ${hex} stays`,
      ].join('\n'),
    );
    expect(out).not.toContain(jwt);
    expect(out).not.toContain('b3BlbnNzaC1rZXktdjEAAAAA');
    expect(out).not.toContain('s3cr3t-pass');
    expect(out).not.toContain('abcdefgh12345678');
    expect(out.split('\n')).toEqual([
      'access [REDACTED] end',
      'key: [REDACTED] after',
      'Authorization: token [REDACTED]',
      '{"token": "[REDACTED]"}',
      'token=[REDACTED]',
      'clone https://vibem:[REDACTED]@gitea.lan/o/r.git',
      'GITEA_ADMIN_TOKEN=[REDACTED] next',
      // A plain 40-hex git SHA is not a secret.
      `commit ${hex} stays`,
    ]);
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

describe('Redactor errors (task 429)', () => {
  it('copies an error whose constructor takes other arguments than a message, without calling it', () => {
    const r = new Redactor();
    const input = new ConfigValidationError('global', [
      { path: 'modes.controller', message: `token=${FAKE_GH_TOKEN}` },
    ]);
    const out = r.redact(input);
    expect(out).toBeInstanceOf(ConfigValidationError);
    expect(out).not.toBe(input);
    expect(out.name).toBe('ConfigValidationError');
    expect(out.layer).toBe('global');
    expect(out.message).toContain('invalid config (global): modes.controller');
    expect(out.message).not.toContain(FAKE_GH_TOKEN);
    expect(JSON.stringify(out.errors)).not.toContain(FAKE_GH_TOKEN);
    expect(input.message).toContain(FAKE_GH_TOKEN);
    class Strict extends Error {
      constructor(n: number) {
        if (typeof n !== 'number') throw new TypeError('n must be a number');
        super(`strict ${n}`, { cause: new Error(`inner ${FAKE_GH_TOKEN}`) });
      }
    }
    const strict = r.redact(new Strict(1));
    expect(strict).toBeInstanceOf(Strict);
    expect(strict.message).toBe('strict 1');
    expect(String((strict.cause as Error).message)).not.toContain(FAKE_GH_TOKEN);
  });

  it('logging such an error does not throw', () => {
    let out = '';
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const log = createLogger({ level: 'error', redactor: new Redactor(), destination: sink });
    expect(() =>
      log.error({ err: new ConfigValidationError('global', [{ path: 'a', message: 'b' }]) }, 'x'),
    ).not.toThrow();
    expect(out).toContain('invalid config (global): a: b');
  });
});

describe('Redactor.redactValues (task 246)', () => {
  it('replaces only registered values of at least 8 characters, no patterns, and keeps untouched input', () => {
    const r = new Redactor();
    r.addSecret('long-secret-value');
    r.addSecret('main');
    const body = {
      title: 'x long-secret-value y',
      tags: ['main', 'long-secret-value'],
      n: 1,
      nested: { a: 'sk-ant-api03-abc' },
    };
    expect(r.redactValues(body)).toEqual({
      title: `x ${REDACTED} y`,
      tags: ['main', REDACTED],
      n: 1,
      nested: { a: 'sk-ant-api03-abc' },
    });
    expect(body.title).toBe('x long-secret-value y');
    const clean = { title: 'nothing here', list: ['a'] };
    expect(r.redactValues(clean)).toBe(clean);
    expect(new Redactor().redactValues(body)).toBe(body);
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
