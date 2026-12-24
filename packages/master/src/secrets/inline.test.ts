import { routes } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { Redactor } from '../redact.js';
import { CREDENTIAL_BODY_ROUTES, redactExceptSecretInputs, SECRET_INPUT_FIELDS, secretNameFrom } from './inline.js';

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

  it('every body field that takes a pasted secret is in SECRET_INPUT_FIELDS (VM-2448)', () => {
    type Def = Record<string, unknown> & { type: string };
    /** The paths (`*` = array item or map key) where the schema accepts exactly `{"value": …}`, like SecretInput. */
    const valueInputs = (schema: unknown, at: string[] = [], seen: unknown[] = []): string[] => {
      const def = (schema as { _zod?: { def: Def } } | undefined)?._zod?.def;
      if (!def || seen.includes(schema)) return [];
      const go = (s: unknown, ...key: string[]) => valueInputs(s, [...at, ...key], [...seen, schema]);
      switch (def.type) {
        case 'object': {
          const shape = def.shape as Record<string, unknown>;
          if (Object.keys(shape).join() === 'value') return [at.join('.')];
          return Object.entries(shape).flatMap(([key, s]) => go(s, key));
        }
        case 'array':
          return go(def.element, '*');
        case 'record':
          return go(def.valueType, '*');
        case 'union':
          return (def.options as unknown[]).flatMap((o) => go(o));
        case 'intersection':
          return [...go(def.left), ...go(def.right)];
        case 'pipe':
          return [...go(def.in), ...go(def.out)];
        case 'lazy':
          return go((def.getter as () => unknown)());
        default:
          return go(def.innerType); // optional, nullable, default, readonly…
      }
    };
    const fields = Object.values(routes as Record<string, { method: string; path: string; body?: unknown }>)
      .map((r) => ({ url: `/api/v1${r.path}`, paths: valueInputs(r.body) }))
      // Exempt as a whole in app.ts.
      .filter(({ url }) => !/^\/api\/v1\/(secrets|auth)\b/.test(url) && !CREDENTIAL_BODY_ROUTES.includes(url))
      .flatMap(({ url, paths }) => [...new Set(paths)].map((path) => `${url} ${path}`));
    expect(fields).toContain('/api/v1/projects/:id/repos mirrors.*.credential'); // the walk finds nested ones
    const listed = Object.entries(SECRET_INPUT_FIELDS).flatMap(([url, paths]) => paths.map((p) => `${url} ${p}`));
    expect(fields.filter((f) => !listed.includes(f))).toEqual([]);
  });
});
