/**
 * An in-memory HashiCorp Vault for unit tests (task VM-852): the endpoints the `vault` adapter calls — sys/health,
 * AppRole login, token lookup-self and KV v2 reads — as a `fetch` replacement. `down` refuses connections like a
 * stopped server, `sealed` answers 503 like a sealed one. The real server is covered by `vault.it.test.ts`.
 */
import type { FetchLike } from '../src/git/fetch.js';

interface Token {
  name: string;
  policies: string[];
  /** Paths (`<mount>/<path>`) the token may read; undefined = every path. */
  read?: string[];
}

export class FakeVault {
  down = false;
  sealed = false;
  version = '1.17.6';
  readonly tokens = new Map<string, Token>();
  readonly roles = new Map<string, { secretIds: Set<string>; ttl: number; read?: string[] }>();
  /** KV v2 data by `<mount>/<path>`. */
  readonly kv = new Map<string, Record<string, unknown>>();
  /** Requests as `METHOD path`. */
  readonly calls: string[] = [];
  private issued = 0;

  put(mountPath: string, data: Record<string, unknown>): void {
    this.kv.set(mountPath, data);
  }

  readonly fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    this.calls.push(`${method} ${u.pathname}`);
    if (this.down) {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }
    const headers = new Headers(init.headers);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const p = u.pathname;
    if (p === '/v1/sys/health') {
      return json(this.sealed ? 503 : 200, {
        initialized: true,
        sealed: this.sealed,
        standby: false,
        version: this.version,
      });
    }
    if (this.sealed) return json(503, { errors: ['Vault is sealed'] });
    const login = /^\/v1\/auth\/([^/]+)\/login$/.exec(p);
    if (login && method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { role_id?: string; secret_id?: string };
      const role = this.roles.get(body.role_id ?? '');
      if (!role || !role.secretIds.has(body.secret_id ?? ''))
        return json(400, { errors: ['invalid role or secret ID'] });
      const token = `hvs.approle-${++this.issued}`;
      this.tokens.set(token, {
        name: 'approle',
        policies: ['default', 'vibem'],
        ...(role.read ? { read: role.read } : {}),
      });
      return json(200, { auth: { client_token: token, lease_duration: role.ttl, policies: ['default', 'vibem'] } });
    }
    const token = this.tokens.get(headers.get('x-vault-token') ?? '');
    if (!token) return json(403, { errors: ['permission denied'] });
    if (p === '/v1/auth/token/lookup-self') {
      return json(200, { data: { display_name: token.name, policies: token.policies } });
    }
    const kv = /^\/v1\/([^/]+)\/data\/(.+)$/.exec(p);
    if (kv && method === 'GET') {
      const where = `${decodeURIComponent(kv[1]!)}/${kv[2]!.split('/').map(decodeURIComponent).join('/')}`;
      if (token.read && !token.read.includes(where))
        return json(403, { errors: ['1 error occurred:\n\t* permission denied\n\n'] });
      const data = this.kv.get(where);
      if (!data) return json(404, { errors: [] });
      return json(200, { data: { data, metadata: { version: 1 } } });
    }
    return json(404, { errors: ['no handler for route'] });
  };
}
