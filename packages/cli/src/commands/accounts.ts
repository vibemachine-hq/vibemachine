// Account commands (task 41, API.md "Nodes, devices, accounts"): the provider account pool.
import type { Account } from '@vibem/shared';
// The light entry: these helpers without the zod schemas (the CLI bundle stays zod-free, task 227, VM-1095).
import {
  ACCOUNT_PLAN_PATTERN,
  currentUsageWindow,
  planLabel,
  planRatio,
  providerWindowOf,
  shownProviderWindow,
  windowCapacity,
} from '@vibem/shared/light';
import { integrationAlias } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { outlast } from '../outlast.js';
import { detail, line, oneLine } from '../output.js';
import { loadProjectSlugs } from './slugs.js';

const PROVIDERS = ['claude', 'codex'];
const KINDS = ['subscription', 'api_key'];

/** `Max 20x (from the login; 20× the base plan)` (VM-970); undefined while the plan is unknown. */
export function planText(a: Pick<Account, 'provider' | 'plan' | 'plan_source'>): string | undefined {
  if (!a.plan) return undefined;
  const ratio = planRatio(a);
  const source = a.plan_source === 'owner' ? 'set by the owner' : 'from the login';
  return `${planLabel(a.plan)} (${source}${ratio && ratio !== 1 ? `; ${ratio}× the base plan` : ''})`;
}

/** `about $10 per 5 h, $60 per week` (VM-969); undefined while neither window has an estimate. */
export function capacityText(a: Account, now: number): string | undefined {
  const usd = (n: number) => (n >= 10 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`);
  const five = windowCapacity(a, 'five_hour', now);
  const week = windowCapacity(a, 'weekly', now);
  const parts = [five !== null ? `${usd(five)} per 5 h` : null, week !== null ? `${usd(week)} per week` : null];
  const known = parts.filter((x): x is string => x !== null);
  return known.length ? `about ${known.join(', ')}` : undefined;
}

function windowText(w: { runs: number; cost_usd: number }): string {
  return `${w.runs} runs, $${w.cost_usd.toFixed(2)}`;
}

/**
 * A provider-reported window (task 528) as of `now`: its share, reset and the report's time; past the reported reset
 * the new window is unknown until the next report (VM-1984), never the old share. undefined = never reported.
 */
export function limitText(
  a: Pick<Account, 'provider_limits'>,
  key: 'five_hour' | 'weekly',
  now: number,
): string | undefined {
  const w = shownProviderWindow(providerWindowOf(a.provider_limits, key), now);
  if (!w || !a.provider_limits) return undefined;
  const at = `reported ${a.provider_limits.updated_at}`;
  if (w.reset) return `reset since the report, unknown (${at})`;
  return `${Math.round(Math.min(1, w.utilization ?? 0) * 100)}% used${w.resets_at ? `, resets ${w.resets_at}` : ''} (${at})`;
}

function credential(a: Account): string {
  return a.secret ? `vault ${a.secret}` : 'node login';
}

function stateLabel(a: Account): string {
  const off = a.enabled === false ? 'disabled, ' : '';
  if (a.state === 'limited' && a.limited_until) return `${off}limited until ${a.limited_until}`;
  return `${off}${a.state}`;
}

function projectList(ctx: Context): string[] | undefined {
  const raw = ctx.strs('projects');
  if (raw.length === 0) return undefined;
  const list = raw
    .flatMap((p) => p.split(','))
    .map((p) => p.trim())
    .filter(Boolean);
  // `--projects all` (or an empty value) clears the restriction.
  return list.length === 1 && list[0] === 'all' ? [] : list;
}

async function nodeNames(ctx: Context, needed: boolean): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!needed || ctx.json) return names;
  try {
    const page = await ctx.call('listNodes', { query: { limit: 500 } as never });
    for (const n of page.items as { id: string; name: string }[]) names.set(n.id, n.name);
  } catch {
    // keep the ids
  }
  return names;
}

export const accountCommands: Command[] = [
  {
    path: ['account', 'ls'],
    summary: 'list accounts in pool order (priority, then name: a run takes the usable one of the lowest priority)',
    list: true,
    async run(ctx) {
      await ctx.list(
        (query) => ctx.call('listAccounts', { query: query as never }),
        (a) =>
          line(
            a.name,
            a.provider,
            a.kind,
            `prio ${a.priority}`,
            stateLabel(a),
            credential(a),
            a.nodes.length ? `${a.nodes.length} node${a.nodes.length === 1 ? '' : 's'}` : '',
            a.allowed_projects.length ? `${a.allowed_projects.length} projects` : '',
          ),
      );
    },
  },
  {
    path: ['account', 'show'],
    summary: 'show an account (ULID or name)',
    args: [{ name: 'account', required: true }],
    async run(ctx) {
      const a = await ctx.call('getAccount', { params: { id: ctx.arg('account') as string } });
      ctx.renamedHint('account', ctx.arg('account') as string, a.name);
      const [slugs, nodes] = await Promise.all([
        loadProjectSlugs(ctx, a.allowed_projects.length > 0),
        nodeNames(ctx, a.nodes.length > 0 || Object.keys(a.node_states).length > 0),
      ]);
      ctx.print(a, () =>
        detail([
          ['account', `${oneLine(a.name)} (${a.id})`],
          ['provider', `${a.provider} ${a.kind}`],
          ['credential', credential(a)],
          ['priority', a.priority],
          ['colour', a.color],
          ['state', stateLabel(a)],
          ['reason', a.state_reason ? oneLine(a.state_reason, 200) : undefined],
          // Nodes holding a credential dir; a refused login is marked (its state is in "node logins").
          [
            'credential on',
            a.nodes.length
              ? a.nodes.map(
                  (id) => (nodes.get(id) ?? id) + (a.node_states[id]?.state === 'invalid' ? ' (invalid)' : ''),
                )
              : a.secret
                ? 'any node'
                : 'none',
          ],
          // Per-node login state (task 215): refused logins wait for a re-login on that node.
          [
            'node logins',
            Object.entries(a.node_states).map(
              ([id, s]) =>
                `${nodes.get(id) ?? id}: ${s.state}` +
                (s.state === 'invalid' ? ` since ${s.invalid_at ?? '?'} (${oneLine(s.reason ?? '', 120)})` : '') +
                (s.last_ok_at ? `, last ok ${s.last_ok_at}` : ''),
            ),
          ],
          ['projects', a.allowed_projects.length ? a.allowed_projects.map((id) => slugs.get(id) ?? id) : 'all'],
          // The provider's share of each window (task 528, VM-1984), like the Accounts page bars.
          ['limit 5 h', limitText(a, 'five_hour', Date.now())],
          ['limit week', limitText(a, 'weekly', Date.now())],
          // The current windows (VM-1282): an elapsed one reads empty, like on the Accounts page.
          ['usage 5 h', windowText(currentUsageWindow(a, 'five_hour', Date.now()))],
          ['usage week', windowText(currentUsageWindow(a, 'weekly', Date.now()))],
          // What a provider window holds (VM-969): our cost in it / the provider's share, once that is known.
          ['capacity', capacityText(a, Date.now())],
          ['plan', planText(a)],
          ['version', a.version],
        ]),
      );
    },
  },
  {
    path: ['account', 'login'],
    summary: 'log a node account in on a node (Codex device login): prints the URL and code to confirm in a browser',
    args: [{ name: 'account', required: true }],
    options: {
      node: { type: 'string', value: '<node>', description: 'node to log in on' },
      wait: { type: 'boolean', description: 'wait until the login finished (up to 16 min)' },
    },
    async run(ctx) {
      const node = ctx.str('node');
      if (!node) throw new UsageError('--node <node> is required', ctx.command);
      const id = ctx.arg('account') as string;
      const started = Date.now();
      const p = await ctx.call('loginAccount', { params: { id }, body: { node } });
      ctx.print(p, () => [
        `Open ${p.url} and enter the code ${p.code} (expires ${p.expires_at}).`,
        ctx.flag('wait')
          ? `Waiting for the login on ${p.node_name}…`
          : `The login finishes on ${p.node_name} once confirmed; check with \`vibem account show ${id}\`.`,
      ]);
      if (!ctx.flag('wait')) return;
      const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      const now = ctx.io.now ?? Date.now;
      const deadline = now() + 16 * 60_000;
      const patient = outlast(ctx.io, deadline);
      for (;;) {
        const a = await patient(() => ctx.call('getAccount', { params: { id } }));
        const at = a.node_states[p.node_id]?.last_login_at;
        if (at && Date.parse(at) >= started - 5000) {
          const done = `Logged in: ${a.name} on ${p.node_name}.`;
          // With --json stdout stays the login (VM-2293).
          if (ctx.json) ctx.err(done);
          else ctx.out(done);
          return;
        }
        if (now() >= deadline) throw new Error('the login did not finish in time (the code expired?)');
        await sleep(2000);
      }
    },
  },
  {
    path: ['account', 'refresh'],
    summary:
      'refresh the account\'s provider-reported limits: one tiny call (cheapest model, low effort, "reply OK") on a node',
    args: [{ name: 'account', required: true }],
    options: {
      node: { type: 'string', value: '<node>', description: 'node to run the call on (default: one that can)' },
    },
    async run(ctx) {
      const id = ctx.arg('account') as string;
      const node = ctx.str('node');
      const r = await ctx.call('refreshAccountLimits', { params: { id }, body: node ? { node } : {} });
      // A failed call is an error (exit 1) unless the caller wants the JSON result.
      if (r.status !== 'ok' && !ctx.json) {
        throw new Error(`the call on ${r.node_name} failed: ${oneLine(r.reason ?? 'unknown', 300)}`);
      }
      ctx.print(r, () => [
        `Limits of ${r.account.name} refreshed on ${r.node_name}.`,
        ...r.windows.map(
          (w) => `  ${w.name}: ${Math.round(w.utilization * 100)}% used${w.resets_at ? `, resets ${w.resets_at}` : ''}`,
        ),
        ...(r.windows.length === 0 ? ['  (the provider reported no limit windows)'] : []),
      ]);
    },
  },
  {
    path: ['account', 'check'],
    summary:
      "check the account's logins now (vault credential and each connected node holding it) with calls that spend no " +
      'limits; a refused login turns invalid',
    args: [{ name: 'account', required: true }],
    async run(ctx) {
      const id = ctx.arg('account') as string;
      const r = await ctx.call('checkAccountLogin', { params: { id } });
      const refused = r.checks.filter((c) => c.status === 'refused');
      // A refused login is an error (exit 1) unless the caller wants the JSON result.
      if (refused.length && !ctx.json) {
        throw new Error(
          `the provider refused ${r.account.name}'s login ${refused.map(where).join(', ')}: ` +
            `${oneLine(refused[0]!.reason ?? 'expired or revoked', 300)}; log in again (\`vibem account login ${r.account.name}\`)`,
        );
      }
      ctx.print(r, () =>
        r.checks.length
          ? [
              `Login check of ${r.account.name}:`,
              ...r.checks.map(
                (c) =>
                  `  ${where(c)}: ${c.status === 'ok' ? 'accepted' : 'not checked'}` +
                  `${c.reason ? ` (${oneLine(c.reason, 200)})` : ''}`,
              ),
            ]
          : [
              r.account.state === 'invalid'
                ? `Nothing to check for ${r.account.name}: its login is invalid; log in again first.`
                : `Nothing to check for ${r.account.name}: no working vault credential and no connected node that ` +
                  'holds its login (an invalid login needs a new login first).',
            ],
      );
    },
  },
  {
    path: ['account', 'setup-token', 'start'],
    summary:
      'Claude "Log in here": a node runs `claude setup-token` and prints a sign-in URL; then `vibem account ' +
      'setup-token finish <login> --code … (--name <new> | --account <a>)`',
    options: {
      node: { type: 'string', value: '<node>', description: 'node to run it on (default: one that can)' },
    },
    async run(ctx) {
      const node = ctx.str('node');
      const r = await ctx.call('startSetupToken', { body: node ? { node } : {} });
      ctx.print(r, () => [
        `Sign in with the Claude subscription (running on ${r.node_name}, expires ${r.expires_at}):`,
        `  ${r.url}`,
        `Then: vibem account setup-token finish ${r.login_id} --code <code> --name <new account>`,
        `  (or --account <existing Claude account> to replace its token)`,
      ]);
    },
  },
  {
    path: ['account', 'setup-token', 'finish'],
    summary: 'finish a Claude "Log in here" with the code shown after sign-in; the token goes straight into the vault',
    args: [{ name: 'login', required: true }],
    options: {
      code: { type: 'string', value: '<code>', description: 'the code from the sign-in page (required)' },
      name: { type: 'string', value: '<name>', description: 'create a new Claude subscription account' },
      account: { type: 'string', value: '<a>', description: 'replace the token of an existing Claude account' },
      priority: { type: 'string', value: '<n>', description: 'pool order of a new account' },
      projects: { type: 'string', multiple: true, value: '<slug,…>', description: 'restrict a new account' },
    },
    async run(ctx) {
      const code = ctx.str('code');
      const name = ctx.str('name');
      const account = ctx.str('account');
      if (!code) throw new UsageError('--code is required', ctx.command);
      if ((name === undefined) === (account === undefined)) {
        throw new UsageError('give exactly one of --name (new account) and --account (re-login)', ctx.command);
      }
      const priority = ctx.int('priority');
      const projects = projectList(ctx) ?? [];
      const r = await ctx.call('finishSetupToken', {
        params: { login_id: ctx.arg('login') as string },
        body: {
          code,
          ...(account !== undefined
            ? { account }
            : {
                create: {
                  name: name!,
                  ...(priority !== undefined ? { priority } : {}),
                  ...(projects.length ? { allowed_projects: projects } : {}),
                },
              }),
        },
      });
      ctx.print(r, () => [`Account ${r.name}: Claude token stored in the vault (${r.secret}).`]);
    },
  },
  {
    path: ['account', 'add'],
    deprecated: integrationAlias('vibem integration add'),
    summary:
      'register an account: --secret NAME for a vault credential (Claude setup-token or API key), ' +
      'none for a node-local login (Codex device login)',
    args: [{ name: 'name', required: true }],
    options: {
      provider: { type: 'string', value: '<claude|codex>', description: 'provider (required)' },
      kind: { type: 'string', value: '<subscription|api_key>', description: 'default subscription' },
      secret: { type: 'string', value: '<NAME>', description: 'vault secret holding the token/key' },
      priority: { type: 'string', value: '<n>', description: 'pool order, lower first (default 0)' },
      projects: { type: 'string', multiple: true, value: '<slug,…>', description: 'restrict to projects' },
    },
    async run(ctx) {
      const provider = ctx.str('provider');
      if (!provider || !PROVIDERS.includes(provider)) {
        throw new UsageError('--provider claude|codex is required', ctx.command);
      }
      const kind = ctx.str('kind') ?? 'subscription';
      if (!KINDS.includes(kind)) throw new UsageError('--kind must be subscription or api_key', ctx.command);
      const priority = ctx.int('priority');
      const projects = projectList(ctx);
      const a = await ctx.call('createAccount', {
        body: {
          name: ctx.arg('name') as string,
          provider: provider as Account['provider'],
          kind: kind as Account['kind'],
          ...(ctx.str('secret') ? { secret: ctx.str('secret') } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(projects ? { allowed_projects: projects } : {}),
        },
      });
      ctx.print(a, () => [`created account ${a.name} (${a.provider} ${a.kind}, ${credential(a)})`]);
    },
  },
  {
    path: ['account', 'set'],
    summary:
      'change an account: --name, --priority, --color, --projects (all = no restriction), --secret / --no-secret, --state ok, --disable / --enable, --plan',
    args: [{ name: 'account', required: true }],
    write: true,
    options: {
      name: { type: 'string', value: '<name>', description: 'rename' },
      priority: { type: 'string', value: '<n>', description: 'pool order, lower first' },
      color: { type: 'string', value: '<0-63>', description: 'palette index of the account colour' },
      projects: { type: 'string', multiple: true, value: '<slug,…|all>', description: 'allowed projects' },
      secret: { type: 'string', value: '<NAME>', description: 'vault secret holding the token/key' },
      'no-secret': { type: 'boolean', description: 'switch to a node-local login' },
      state: { type: 'string', value: 'ok', description: 'back to ok after a re-login (clears limits)' },
      node: { type: 'string', value: '<node>', description: 'with --state ok: only the login on this node' },
      disable: { type: 'boolean', description: 'switch the account off: no new run uses it, running ones finish' },
      enable: { type: 'boolean', description: 'switch the account on again' },
      plan: {
        type: 'string',
        value: '<plan|auto>',
        description: 'subscription plan (pro, max_5x, max_20x, plus, …); auto = the one read from the login',
      },
    },
    async run(ctx) {
      const state = ctx.str('state');
      if (state !== undefined && state !== 'ok') throw new UsageError('--state only accepts ok', ctx.command);
      if (ctx.str('node') && state !== 'ok') throw new UsageError('--node goes with --state ok', ctx.command);
      if (ctx.flag('disable') && ctx.flag('enable')) {
        throw new UsageError('--disable and --enable exclude each other', ctx.command);
      }
      if (ctx.str('secret') && ctx.flag('no-secret')) {
        throw new UsageError('--secret and --no-secret exclude each other', ctx.command);
      }
      const planArg = ctx.str('plan');
      if (planArg !== undefined && planArg !== 'auto' && !ACCOUNT_PLAN_PATTERN.test(planArg)) {
        throw new UsageError('--plan takes a lower-case plan name like max_5x, or auto', ctx.command);
      }
      const priority = ctx.int('priority');
      const color = ctx.int('color', { min: 0, max: 63 });
      const projects = projectList(ctx);
      const body = {
        ...(ctx.str('name') ? { name: ctx.str('name') } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(projects ? { allowed_projects: projects } : {}),
        ...(ctx.str('secret') ? { secret: ctx.str('secret') } : {}),
        ...(ctx.flag('no-secret') ? { secret: null } : {}),
        ...(state ? { state: 'ok' as const } : {}),
        ...(ctx.str('node') ? { node: ctx.str('node') } : {}),
        ...(ctx.flag('disable') ? { enabled: false } : ctx.flag('enable') ? { enabled: true } : {}),
        ...(planArg !== undefined ? { plan: planArg === 'auto' ? null : planArg } : {}),
      };
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const ref = ctx.arg('account') as string;
      const a = await ctx.call('updateAccount', { params: { id: ref }, body });
      if (!body.name) ctx.renamedHint('account', ref, a.name);
      ctx.print(a, () => [
        body.name && body.name !== ref
          ? `renamed account ${ref} → ${a.name} (v${a.version}, ${stateLabel(a)})`
          : `updated account ${a.name} (v${a.version}, ${stateLabel(a)})`,
      ]);
    },
  },
  {
    path: ['account', 'rm'],
    deprecated: integrationAlias('vibem integration rm'),
    summary: 'delete an account (its runs keep running history without it)',
    args: [{ name: 'account', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteAccount', { params: { id: ctx.arg('account') as string } });
      ctx.print(res, () => [`deleted account ${ctx.arg('account') as string}`]);
    },
  },
];

/** Where a login check ran (VM-2209): the vault credential or a node. */
function where(c: { node_name: string | null }): string {
  return c.node_name ? `on ${c.node_name}` : 'in the vault';
}
