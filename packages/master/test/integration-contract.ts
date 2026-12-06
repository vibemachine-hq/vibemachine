/**
 * Integration adapter contract suite (SPEC §17.44.9 item 1, task VM-822): the one shared suite every
 * {@link IntegrationAdapter} must pass, whatever its provider. A test file calls
 * {@link describeIntegrationAdapterContract} with a `setup` that puts the adapter in each scenario — the fake adapter
 * with scripted answers (`src/integrations/contract.test.ts`, part of the normal gate), a real adapter on recorded HTTP
 * fixtures (`test/http-fixtures.ts`), or a real adapter against a self-hosted service in a container
 * (`scripts/it-services.mjs`).
 *
 * Scenarios: `ok` (a valid credential with every scope), `missing_scopes` (a credential lacking a scope),
 * `unreachable` (no answer: refused connection, DNS, timeout) and `unauthorized` (the provider rejects the
 * credential: revoked or expired). `ok` and `unreachable` are mandatory; the other two may answer null when the
 * provider has no scopes or no credential (the test is then skipped and says why).
 *
 * Checked for every scenario: the static shape (kinds, auth methods, presets), `test`/`health`/`detect` never throw
 * where they must answer (`detect` may reject when unreachable), capability names belong to the adapter's kinds,
 * errors are short readable sentences (no HTML page, no stack), and **no credential** — the secret, the extra
 * secrets, their URL-encoded and Basic forms — appears in any result, error or log line (console output is captured
 * during the calls; `logs()` adds the adapter's own logger). Ops join the suite with VM-821.
 */
import {
  INTEGRATION_AUTH_METHODS,
  INTEGRATION_CAPABILITIES,
  INTEGRATION_KINDS,
  type IntegrationAdapter,
  type IntegrationCapability,
  type IntegrationConfig,
  type IntegrationHealthOutcome,
  type IntegrationTestOutcome,
} from '@vibem/shared';
import { describe, expect, it, vi } from 'vitest';

export const CONTRACT_SCENARIOS = ['ok', 'missing_scopes', 'unreachable', 'unauthorized'] as const;
export type ContractScenario = (typeof CONTRACT_SCENARIOS)[number];

/** Longest error text an adapter may answer (the service keeps 2000 characters; a sentence is far shorter). */
export const CONTRACT_ERROR_MAX = 1000;

export interface ContractSubject {
  adapter: IntegrationAdapter;
  /** The integration as the core would pass it: credentials resolved. */
  config: IntegrationConfig;
  /** `missing_scopes`: the capability that must come back not ok, and (optionally) the scopes it must name. */
  missing?: { capability: string; scopes?: readonly string[] };
  /** Lines the adapter wrote through its own logger (console output is captured by the suite itself). */
  logs?: () => readonly string[];
  /** After the scenario's calls, e.g. a replayed fixture checking every recorded exchange was used. */
  done?: () => void | Promise<void>;
}

export interface ContractOptions {
  /** Builds a fresh subject for a scenario; null = the provider cannot be in that state (only optional scenarios). */
  setup(scenario: ContractScenario): ContractSubject | null | Promise<ContractSubject | null>;
}

const OPTIONAL: ReadonlySet<ContractScenario> = new Set(['missing_scopes', 'unauthorized']);

// ── pure checks (unit-tested on their own in contract.test.ts) ────────────────

/** The credential values of a config and the forms they travel in (URL-encoded, HTTP Basic). At least 4 characters. */
export function credentialForms(cfg: IntegrationConfig): string[] {
  const raw = [cfg.auth.secret, ...Object.values(cfg.auth.extra)].filter((v): v is string => !!v && v.length >= 4);
  const forms = new Set<string>();
  for (const v of raw) {
    forms.add(v);
    forms.add(encodeURIComponent(v));
    forms.add(Buffer.from(v).toString('base64'));
    if (cfg.auth.username) forms.add(Buffer.from(`${cfg.auth.username}:${v}`).toString('base64'));
  }
  return [...forms];
}

/** Which credential forms appear in `text` (masked: first two characters and the length, never the value). */
export function credentialLeaks(text: string, cfg: IntegrationConfig): string[] {
  return credentialForms(cfg)
    .filter((f) => text.includes(f))
    .map((f) => `${f.slice(0, 2)}… (${f.length} chars)`);
}

/** Problems with the adapter's static description. */
export function staticProblems(adapter: IntegrationAdapter): string[] {
  const out: string[] = [];
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(adapter.name)) out.push(`name "${adapter.name}" is not a provider slug`);
  if (adapter.kinds.length === 0) out.push('no kinds');
  for (const k of adapter.kinds) if (!INTEGRATION_KINDS.includes(k)) out.push(`unknown kind ${k}`);
  if (adapter.authMethods.length === 0) out.push('no auth methods');
  for (const m of adapter.authMethods)
    if (!(INTEGRATION_AUTH_METHODS as readonly string[]).includes(m)) out.push(`unknown auth method ${m}`);
  if (typeof adapter.capabilities?.dryRun !== 'boolean') out.push('capabilities.dryRun is not a boolean');
  const presets = adapter.presets ?? [];
  if (new Set(presets.map((p) => p.id)).size !== presets.length) out.push('duplicate preset ids');
  for (const p of presets) {
    if (p.url !== undefined && !/^https?:\/\/[^\s@/]+/.test(p.url)) out.push(`preset ${p.id}: url is not http(s)`);
  }
  return out;
}

/** Problems with a capability list: names outside the adapter's kinds, duplicates, inconsistent ok/missing scopes. */
export function capabilityProblems(adapter: IntegrationAdapter, caps: readonly IntegrationCapability[]): string[] {
  const allowed = new Set(adapter.kinds.flatMap((k) => INTEGRATION_CAPABILITIES[k] ?? []));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of caps) {
    if (!allowed.has(c.name)) out.push(`capability ${c.name} is not one of its kinds (${adapter.kinds.join(', ')})`);
    if (seen.has(c.name)) out.push(`capability ${c.name} listed twice`);
    seen.add(c.name);
    if (c.ok && c.missing_scopes.length > 0) out.push(`capability ${c.name} is ok but lists missing scopes`);
    if (!Array.isArray(c.missing_scopes)) out.push(`capability ${c.name}: missing_scopes is not a list`);
  }
  return out;
}

/** Problems with an error text: empty, too long, an HTML page, a stack trace. */
export function errorProblems(error: string | null | undefined): string[] {
  if (typeof error !== 'string' || error.trim() === '') return ['no error text'];
  const out: string[] = [];
  if (error.length > CONTRACT_ERROR_MAX) out.push(`error is ${error.length} characters (max ${CONTRACT_ERROR_MAX})`);
  if (/<\s*(html|!doctype|body)\b/i.test(error)) out.push('error carries an HTML page');
  if (/\n\s+at .+:\d+:\d+/.test(error)) out.push('error carries a stack trace');
  return out;
}

// ── the suite ─────────────────────────────────────────────────────────────

interface Captured {
  lines: string[];
  restore(): void;
}

/** Captures console output while an adapter runs (not forwarded: the suite only inspects it). */
function captureConsole(): Captured {
  const lines: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' '));
    }),
  );
  return { lines, restore: () => spies.forEach((s) => s.mockRestore()) };
}

function safeJson(v: unknown): string {
  if (v instanceof Error) return `${v.name}: ${v.message}\n${v.stack ?? ''}`;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

interface Calls {
  test: IntegrationTestOutcome;
  health: IntegrationHealthOutcome;
  detect: { caps: readonly IntegrationCapability[] } | { error: string };
  text: string;
}

async function callAll(s: ContractSubject): Promise<Calls> {
  const cap = captureConsole();
  try {
    const test = await s.adapter.test(s.config);
    const health = await s.adapter.health(s.config);
    let detect: Calls['detect'];
    try {
      detect = { caps: await s.adapter.detect(s.config) };
    } catch (err) {
      detect = { error: err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err) };
    }
    const text = [safeJson(test), safeJson(health), safeJson(detect), ...cap.lines, ...(s.logs?.() ?? [])].join('\n');
    return { test, health, detect, text };
  } finally {
    cap.restore();
  }
}

/**
 * Registers the contract suite for one adapter. Use in a `*.test.ts` file:
 * `describeIntegrationAdapterContract('fake', { setup: (scenario) => … })`.
 */
export function describeIntegrationAdapterContract(label: string, opts: ContractOptions): void {
  describe(`integration adapter contract: ${label} (VM-822)`, () => {
    const subject = async (scenario: ContractScenario, skip: (why: string) => void): Promise<ContractSubject> => {
      const s = await opts.setup(scenario);
      if (s) return s;
      if (!OPTIONAL.has(scenario)) throw new Error(`setup must support the mandatory scenario ${scenario}`);
      skip(`${label} cannot be put in scenario ${scenario}`);
      throw new Error('unreachable'); // skip() throws; keeps the type checker honest
    };

    it('describes itself: provider slug, kinds, auth methods, presets', async () => {
      const s = await subject('ok', () => undefined);
      expect(staticProblems(s.adapter)).toEqual([]);
    });

    it('ok: test passes with identity, capabilities of its kinds; health ok; detect agrees; no credential leaks', async (ctx) => {
      const s = await subject('ok', (why) => ctx.skip(why));
      const r = await callAll(s);
      expect(r.test.ok, r.test.error ?? '').toBe(true);
      expect(r.test.reachable).toBe(true);
      expect(capabilityProblems(s.adapter, r.test.capabilities)).toEqual([]);
      if (s.adapter.kinds.some((k) => (INTEGRATION_CAPABILITIES[k] ?? []).length > 0)) {
        expect(r.test.capabilities.length, 'a test reports the capabilities it detected').toBeGreaterThan(0);
      }
      expect(r.health.ok, r.health.error ?? '').toBe(true);
      expect(r.health.revoked ?? false).toBe(false);
      expect('caps' in r.detect, 'detect answers when the provider is reachable').toBe(true);
      if ('caps' in r.detect) {
        expect(capabilityProblems(s.adapter, r.detect.caps)).toEqual([]);
        expect(r.detect.caps.map((c) => c.name).sort()).toEqual(r.test.capabilities.map((c) => c.name).sort());
      }
      expect(credentialLeaks(r.text, s.config)).toEqual([]);
      await s.done?.();
    });

    it('missing_scopes: the capability is not ok and names the scopes; no credential leaks', async (ctx) => {
      const s = await subject('missing_scopes', (why) => ctx.skip(why));
      const r = await callAll(s);
      expect(r.test.reachable).toBe(true);
      expect(capabilityProblems(s.adapter, r.test.capabilities)).toEqual([]);
      const want = s.missing?.capability;
      const hit = r.test.capabilities.find((c) => (want ? c.name === want : !c.ok));
      expect(hit, `a capability ${want ?? ''} reported as missing`).toBeDefined();
      expect(hit?.ok).toBe(false);
      expect(hit?.missing_scopes.length, 'the scopes it lacks are named').toBeGreaterThan(0);
      for (const scope of s.missing?.scopes ?? []) expect(hit?.missing_scopes).toContain(scope);
      expect(credentialLeaks(r.text, s.config)).toEqual([]);
      await s.done?.();
    });

    it('unreachable: test and health answer (no throw) with a short error; nothing marked revoked; no leaks', async (ctx) => {
      const s = await subject('unreachable', (why) => ctx.skip(why));
      const r = await callAll(s);
      expect(r.test.ok).toBe(false);
      expect(r.test.reachable).toBe(false);
      expect(errorProblems(r.test.error)).toEqual([]);
      expect(r.health.ok).toBe(false);
      expect(errorProblems(r.health.error)).toEqual([]);
      expect(r.health.revoked ?? false, 'an outage is not a revoked credential').toBe(false);
      expect(credentialLeaks(r.text, s.config)).toEqual([]);
      await s.done?.();
    });

    it('unauthorized: reachable but not ok, health marks the credential revoked; no leaks', async (ctx) => {
      const s = await subject('unauthorized', (why) => ctx.skip(why));
      const r = await callAll(s);
      expect(r.test.ok).toBe(false);
      expect(r.test.reachable, 'the provider answered (with 401/403)').toBe(true);
      expect(errorProblems(r.test.error)).toEqual([]);
      expect(r.health.ok).toBe(false);
      expect(r.health.revoked, 'a rejected credential goes to failing at once (§17.44.3)').toBe(true);
      expect(errorProblems(r.health.error)).toEqual([]);
      expect(credentialLeaks(r.text, s.config)).toEqual([]);
      await s.done?.();
    });
  });
}

/** A config for contract setups: a token integration of `adapter` with the given secret. */
export function contractConfig(
  adapter: Pick<IntegrationAdapter, 'name' | 'kinds'>,
  secret: string,
  over: Partial<Omit<IntegrationConfig, 'auth'>> & { auth?: Partial<IntegrationConfig['auth']> } = {},
): IntegrationConfig {
  const { auth, ...rest } = over;
  return {
    id: '01M9CONTRACT0000000000000A',
    name: `${adapter.name}-contract`,
    provider: adapter.name,
    kinds: adapter.kinds,
    url: 'https://provider.example.com',
    settings: {},
    ...rest,
    auth: { method: 'token', username: null, secret, extra: {}, ...auth },
  };
}
