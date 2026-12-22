/**
 * VM-2222: Settings › Secrets › Replace shows the secret's projects as chips. With the last chip removed the dialog says
 * "By name only — stays on the master", but it leaves `project_ids` out of `POST /secrets` when the list is empty, and
 * the API keeps the scope when it is left out (SecretPut: "Kept on replace when omitted"). The secret goes on being
 * injected into every run of that project.
 * There is no DOM here: the dialog is rendered in the state after the chip was removed (`scoped` starts from
 * `replacing.project_ids`), its save function is taken from react-query, and the request goes to a real master.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import {
  MutationObserver,
  QueryClient,
  QueryClientProvider,
} from '../../../../packages/web/node_modules/@tanstack/react-query/build/modern/index.js';
import React from '../../../../packages/web/node_modules/react/index.js';
import { renderToString } from '../../../../packages/web/node_modules/react-dom/server.node.js';
import { SecretDialog } from '../../../../packages/web/src/pages/settings/VaultSettings.js';

let db: MasterDatabase;
let app: FastifyInstance;
let vault: SecretVault;
let owner: string;
let projects: string[];
beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const redactor = new Redactor();
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32), redactor });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens, vault });
  projects = ['shop', 'blog'].map((slug) => db.repos.projects.create({ slug, name: slug }).id);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await app.close();
  db.close();
});

/** Replaces a secret of the project `shop` in the dialog with the chips left as `chips`; its project_ids afterwards. */
async function replaceWith(chips: string[]): Promise<string[]> {
  vault.put({ name: 'STRIPE_KEY', value: 'old-fake-value', project_ids: [projects[0]!] }); // secret-scan: allow (fake)
  const secret = vault.get('STRIPE_KEY')!;
  let save: (() => Promise<unknown>) | undefined;
  const setOptions = MutationObserver.prototype.setOptions;
  vi.spyOn(MutationObserver.prototype, 'setOptions').mockImplementation(function (this: never, o: never) {
    save = (o as { mutationFn: () => Promise<unknown> }).mutationFn;
    return setOptions.call(this, o);
  });
  const html = renderToString(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      React.createElement(SecretDialog as never, {
        project: undefined,
        existing: [secret],
        replacing: { ...secret, project_ids: chips },
        onClose: () => undefined,
      } as never),
    ),
  );
  expect(html).toContain(chips.length ? 'Injected as an environment variable' : 'By name only');
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    const body = { ...(JSON.parse(String(init.body)) as object), value: 'new-fake-value' }; // secret-scan: allow (fake)
    const res = await app.inject({
      method: init.method as 'POST',
      url: String(url).replace(/^https?:\/\/[^/]+/, ''),
      headers: { authorization: `Bearer ${owner}` },
      payload: body,
    });
    return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
  });
  await save!();
  expect(vault.reveal('STRIPE_KEY')).toBe('new-fake-value');
  return vault.get('STRIPE_KEY')!.project_ids;
}

it('control: another project instead of the first one is stored', async () => {
  expect(await replaceWith([projects[1]!])).toEqual([projects[1]]);
});
it('without any project the secret is no longer injected into the runs of the first one', async () => {
  expect(await replaceWith([])).toEqual([]);
  expect(vault.valuesForProject(projects[0]!).values).toEqual({});
});
