import type { AuthMe } from '@vibem/shared';
import { ApiError, buildIdent, createClient, VERSION } from '@vibem/shared/light';
import type { Command } from '../command.js';
import { UsageError } from '../command.js';
import { line } from '../output.js';
import { readConfigFile, writeConfigFile } from '../settings.js';

/** Set by the CLI bundle (`build.mjs`, task VM-533): the build stamp it was bundled from; absent from sources. */
declare const __VIBEM_CLI_BUILD__:
  { version?: string | null; commit: string | null; dirty: boolean | null } | undefined;

/**
 * The CLI's build identity (task VM-533): `0.4.0+3ecb144f`, `0.4.0+unknown` from sources; a nightly bundle carries its
 * stamped version (`0.5.1-nightly.20261209+3ecb144f`, VM-1385).
 */
export function cliBuild(): string {
  const stamp = typeof __VIBEM_CLI_BUILD__ === 'undefined' ? null : __VIBEM_CLI_BUILD__;
  return buildIdent({ version: stamp?.version || VERSION, commit: stamp?.commit ?? null, dirty: stamp?.dirty ?? null });
}

const describeAuth = (me: AuthMe) =>
  me.authenticated ? `authenticated as ${me.scope ?? '?'} via ${me.via ?? '?'}` : 'not authenticated';

export const coreCommands: Command[] = [
  {
    path: ['version'],
    summary: 'print the CLI version',
    async run(ctx) {
      const build = cliBuild();
      ctx.print({ version: VERSION, build }, () => [build]);
    },
  },
  {
    path: ['status'],
    summary: 'master health, versions and who you are',
    async run(ctx) {
      const [health, version, me] = await Promise.all([
        ctx.call('getHealth'),
        ctx.call('getVersion'),
        ctx.call('getAuthMe'),
      ]);
      ctx.print({ api: ctx.settings.api, health, version, auth: me }, () => [
        line(ctx.settings.api, health.status, `role ${health.role}`, `up ${health.uptime_s}s`),
        line(
          `master ${version.build ?? version.version}`,
          `protocol ${version.protocol}`,
          `api ${version.api}`,
          `cli ${cliBuild()}`,
        ),
        // Build stamp (task 371): absent when the master runs from sources.
        ...(version.commit
          ? [
              line(
                `commit ${version.commit.slice(0, 12)}${version.dirty ? ' (dirty)' : ''}`,
                version.built_at ? `built ${version.built_at}` : '',
                version.image ? `image ${version.image}` : '',
              ),
            ]
          : []),
        describeAuth(me),
      ]);
    },
  },
  {
    path: ['whoami'],
    summary: 'the identity of the current token or session',
    async run(ctx) {
      const me = await ctx.call('getAuthMe');
      ctx.print(me, () => [describeAuth(me)]);
      return me.authenticated ? 0 : 1;
    },
  },
  {
    path: ['login'],
    summary: 'log in as the owner (password on stdin) and store an owner token in the config file',
    options: {
      name: { type: 'string', value: '<name>', description: 'token name (default vibem-cli@<host>)' },
    },
    async run(ctx) {
      const password = (await ctx.io.readStdin()).replace(/\r?\n$/, '');
      if (!password) throw new UsageError('pipe the owner password on stdin: vibem login < password-file', ctx.command);
      const fetchFn = ctx.io.fetch ?? ((url: string, init: Parameters<typeof fetch>[1]) => globalThis.fetch(url, init));
      const loginUrl = ctx.client.url('authLogin');
      const res = await fetchFn(loginUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        const body = (await res
          .text()
          .then((t) => JSON.parse(t) as unknown)
          .catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined;
        throw new ApiError(res.status, body?.error?.code ?? 'unauthorized', body?.error?.message ?? 'login failed');
      }
      const setCookie = (res as unknown as { headers?: { get(name: string): string | null } }).headers?.get(
        'set-cookie',
      );
      const cookie = setCookie?.split(';')[0];
      if (!cookie) throw new ApiError(res.status, 'unauthorized', 'login did not return a session');
      const name = ctx.str('name') ?? `vibem-cli@${ctx.io.hostname()}`.slice(0, 100);
      // A client of its own: the session cookie must not be shadowed by a stale stored token.
      const session = createClient({
        baseUrl: ctx.settings.api,
        headers: { cookie, 'x-request-id': ctx.invocation },
        ...(ctx.io.fetch ? { fetch: ctx.io.fetch } : {}),
      });
      const created = await session.ops.createToken(
        { body: { name, scope: 'owner' } },
        {
          idempotencyKey: `${ctx.invocation}-login`,
        },
      );
      const file = await readConfigFile(ctx.io, ctx.settings.configPath);
      await writeConfigFile(ctx.io, ctx.settings.configPath, {
        ...file,
        api: ctx.settings.api,
        token: created.secret,
        token_id: created.token.id,
      } as never);
      // End the browser-style session: the CLI uses the token from now on.
      await fetchFn(ctx.client.url('authLogout'), { method: 'POST', headers: { cookie } }).catch(() => undefined);
      ctx.print({ token: created.token, config: ctx.settings.configPath }, () => [
        `logged in: token ${created.token.name ?? created.token.id} saved to ${ctx.settings.configPath}`,
      ]);
    },
  },
  {
    path: ['logout'],
    summary: 'revoke the stored CLI token and remove it from the config file',
    async run(ctx) {
      const file = (await readConfigFile(ctx.io, ctx.settings.configPath)) as { token?: string; token_id?: string };
      if (!file.token) {
        ctx.print({ ok: true }, () => ['no stored token']);
        return;
      }
      if (file.token_id) {
        await ctx.call('deleteToken', { params: { id: file.token_id } }).catch((err: unknown) => {
          if (!(err instanceof ApiError) || (err.status !== 404 && err.status !== 401)) throw err;
        });
      }
      const { token: _token, token_id: _id, ...rest } = file;
      await writeConfigFile(ctx.io, ctx.settings.configPath, rest);
      ctx.print({ ok: true }, () => ['logged out: token revoked and removed']);
    },
  },
];
