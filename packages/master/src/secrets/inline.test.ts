import { routes } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { Redactor } from '../redact.js';
import { CREDENTIAL_BODY_ROUTES, redactExceptSecretInputs, secretNameFrom } from './inline.js';

describe('inline secrets helpers (task VM-65)', () => {
  it('secretNameFrom makes a valid env-style name', () => {
    expect(secretNameFrom('GITEA_TOKEN_gitea.lan')).toBe('GITEA_TOKEN_GITEA_LAN');
    expect(secretNameFrom('MCP_my-server_api key')).toBe('MCP_MY_SERVER_API_KEY');
    expect(secretNameFrom('1password')).toBe('S_1PASSWORD');
    expect(secretNameFrom('--')).toBe('SECRET');
    expect(secretNameFrom('A'.repeat(300))).toHaveLength(100);
  });

  it('redactExceptSecretInputs exempts only {value} at the listed paths', () => {
    const redactor = new Redactor();
    redactor.addSecret('registered-secret-value');
    const v = 'registered-secret-value';
    const body = {
      name: `x ${v}`,
      token_secret: { value: v },
      other: { value: v },
      env: { A: { value: v }, B: `plain ${v}`, C: { value: v, extra: 1 } },
    };
    const out = redactExceptSecretInputs(body, ['token_secret', 'env.*'], (b) => redactor.redactValues(b));
    expect(out).toEqual({
      name: 'x [REDACTED]',
      token_secret: { value: v },
      other: { value: '[REDACTED]' },
      env: { A: { value: v }, B: 'plain [REDACTED]', C: { value: '[REDACTED]', extra: 1 } },
    });
    // Nothing to exempt: the plain redaction.
    expect(
      redactExceptSecretInputs({ token_secret: 'NAME', n: v }, ['token_secret'], (b) => redactor.redactValues(b)),
    ).toEqual({
      token_secret: 'NAME',
      n: '[REDACTED]',
    });
  });
});

describe('request-body redaction exemptions (task VM-296)', () => {
  it('every public route that takes a body (its credential) is exempt; /auth/* is exempt by prefix', () => {
    const publicWithBody = Object.values(
      routes as Record<string, { path: string; scopes: readonly string[]; body?: unknown }>,
    )
      .filter((r) => r.scopes.includes('public') && r.body !== undefined && !r.path.startsWith('/auth/'))
      .map((r) => `/api/v1${r.path}`)
      .sort();
    expect(publicWithBody).toEqual(['/api/v1/nodes/join', '/api/v1/probes/register']);
    for (const path of publicWithBody) expect(CREDENTIAL_BODY_ROUTES).toContain(path);
    expect(CREDENTIAL_BODY_ROUTES).toContain('/api/v1/provisions/:id/exec');
  });
});
