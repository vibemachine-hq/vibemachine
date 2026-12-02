/**
 * Who may do what in the built-in registry (task VM-292, SPEC §17.40). HTTP Basic (Docker and BuildKit send it after
 * a Basic challenge); the password is a credential, the username is ignored:
 * - an owner API token: everything (catalog, pull, push, delete);
 * - a node token: pull and push of every repository (the node image and project images), no delete;
 * - a live join token (not used up): pull of the node image repository only;
 * - a registry token the master signed (`vmreg_…`, HMAC with a key in the registry dir): the repositories and actions
 *   it names, until it expires — handed to nodes for a test, a node image build, a deployment or a join pull, and to
 *   the owner's build one-liner (VM-292). Never stored; a new key revokes all of them.
 * No anonymous access.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type RegistryAction = 'pull' | 'push' | 'delete';

export interface RegistryAccess {
  who: string;
  /** May list the catalog (owner and master-internal access). */
  catalog: boolean;
  can(name: string, action: RegistryAction): boolean;
}

export const REGISTRY_TOKEN_PREFIX = 'vmreg_';

export interface RegistryTokenClaims {
  /** Who it was issued for (audit, logs). */
  sub: string;
  /** Repository names; a trailing `*` matches any rest (`ns/proj-*`, `ns/*`), `*` alone = all. */
  repos: string[];
  actions: RegistryAction[];
  /** Expiry, epoch ms. */
  exp: number;
  /** May list the catalog. */
  catalog?: boolean;
  /** May download the master's build context (the owner's node image build line, VM-292). */
  source?: boolean;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export const repoMatches = (pattern: string, name: string): boolean =>
  pattern === name || (pattern.endsWith('*') && name.startsWith(pattern.slice(0, -1)));

/** Signs and verifies registry tokens with a key kept in `<dir>/token.key` (0600; created on first use). */
export class RegistryTokens {
  private readonly key: Buffer;

  constructor(
    source: { dir: string } | { key: Buffer },
    private readonly now: () => number = Date.now,
  ) {
    if ('key' in source) this.key = source.key;
    else {
      const file = join(source.dir, 'token.key');
      if (!existsSync(file)) {
        mkdirSync(source.dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
      }
      this.key = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
    }
  }

  mint(claims: Omit<RegistryTokenClaims, 'exp'> & { ttlMs: number }): string {
    const { ttlMs, ...rest } = claims;
    const payload = b64(JSON.stringify({ ...rest, exp: this.now() + ttlMs }));
    return `${REGISTRY_TOKEN_PREFIX}${payload}.${this.sign(payload)}`;
  }

  verify(token: string): RegistryTokenClaims | null {
    if (!token.startsWith(REGISTRY_TOKEN_PREFIX)) return null;
    const [payload, sig] = token.slice(REGISTRY_TOKEN_PREFIX.length).split('.');
    if (!payload || !sig) return null;
    const want = Buffer.from(this.sign(payload));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as RegistryTokenClaims;
      if (typeof claims.exp !== 'number' || claims.exp <= this.now()) return null;
      if (!Array.isArray(claims.repos) || !Array.isArray(claims.actions)) return null;
      return claims;
    } catch {
      return null;
    }
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.key).update(payload).digest('base64url');
  }
}

/** The API token grant a secret resolves to (TokenService.resolve), as far as the registry cares. */
export type ApiGrantCheck = (secret: string) => { kind: string } | undefined;

export interface RegistryAuthDeps {
  tokens: RegistryTokens;
  apiGrant: ApiGrantCheck;
  /** The node image repository (`<namespace>/vibemachine`) a join token may pull. */
  nodeImageRepo: () => string;
}

const FULL: RegistryAction[] = ['pull', 'push', 'delete'];

/** The access an `Authorization` header carries, or undefined (→ 401 with a Basic challenge). */
export function registryAccess(header: string | undefined, deps: RegistryAuthDeps): RegistryAccess | undefined {
  let secret: string | undefined;
  if (header?.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString();
    secret = decoded.slice(decoded.indexOf(':') + 1);
  } else if (header?.startsWith('Bearer ')) secret = header.slice(7).trim();
  if (!secret) return undefined;
  const claims = deps.tokens.verify(secret);
  if (claims) {
    return {
      who: `token:${claims.sub}`,
      catalog: claims.catalog === true,
      can: (name, action) => claims.actions.includes(action) && claims.repos.some((p) => repoMatches(p, name)),
    };
  }
  if (secret.startsWith(REGISTRY_TOKEN_PREFIX)) return undefined;
  const grant = deps.apiGrant(secret);
  switch (grant?.kind) {
    case 'owner':
      return { who: 'owner', catalog: true, can: (_n, action) => FULL.includes(action) };
    case 'node':
      return { who: 'node', catalog: false, can: (_n, action) => action === 'pull' || action === 'push' };
    case 'join':
      return { who: 'join', catalog: false, can: (name, action) => action === 'pull' && name === deps.nodeImageRepo() };
    default:
      return undefined;
  }
}
