/**
 * The "Test connection" pattern of setup dialogs (task VM-2186, research VM-2178): one result shape every setup test
 * maps to (integrations, accounts, repos, MCP servers), and the rules the dialogs share:
 * 1. a Test button in the dialog tests the draft (nothing is stored);
 * 2. a failing test turns the dialog's Add / Save into "Add anyway" / "Save anyway" (half-ready setups stay possible:
 *    a node not connected yet, a token minted later);
 * 3. the stored entity is tested right after save, and a failure stays in view instead of being swallowed;
 * 4. the test passes only when the capabilities the entity's roles need are there (git: push and merge, notify: send,
 *    registry: pull and push), not merely when the service answers;
 * 5. a test that could not tell (`not_tested`, VM-2703) is neither green nor red and keeps the plain Add / Save.
 */
import { roleNeeding, ROLE_CAPABILITIES } from '@vibem/shared';
import type { IntegrationTestResult, McpCheckList, RepoAccessResult } from '@vibem/shared';
import { capitalFirst } from '../lib/capitalFirst.js';

/** One thing a test checked: a capability (`push`), a node (`node-a`), an access (`read`). */
export interface ConnectionCheck {
  name: string;
  ok: boolean;
  detail: string | null;
  /** The role that needs it (`git`, `notify`, …): a failed check with a role fails the whole test. */
  needed_by: string | null;
  /** The test could not tell (VM-2191: a registry push it could not try): neither passed nor failed. */
  unchecked?: boolean;
}

/** What a setup test found, in the words a dialog shows. */
export interface ConnectionResult {
  /** The service answered and every check a role needs passed. */
  ok: boolean;
  /** One line: `ok · as vibem-bot` or the reason it failed. */
  summary: string;
  checks: ConnectionCheck[];
  tested_at: string | null;
  /** The test could not tell (VM-2703; why is in `summary`): not ok, but no failure either. */
  not_tested?: boolean;
  /** What will fail although the test passed, each with its fix (VM-3176). */
  warnings?: readonly string[];
}

/** What each role needs and which role needs a capability: shared with the master's health (VM-2187). */
export { ROLE_CAPABILITIES, roleNeeding };

/**
 * An integration (or AI account) test for an integration of `kinds`: a capability its role needs that the credential
 * lacks fails the test, with the missing scopes in its line (VM-2186: a read-only Gitea token passed as "ok").
 */
export function fromIntegrationTest(r: IntegrationTestResult, kinds: readonly string[]): ConnectionResult {
  const checks: ConnectionCheck[] = r.capabilities.map((c) => {
    // A capability the adapter could not try (`not checked: …`, VM-2191) fails no role; a missing pull token says so in
    // its detail already (`nodes will not be able to pull: add a pull token`).
    const unchecked = !c.ok && c.missing_scopes.length === 0 && /^not checked\b/i.test(c.detail ?? '');
    const scopes = c.missing_scopes.filter((s) => !(s === 'pull token' && c.detail));
    return {
      name: c.name,
      ok: c.ok,
      detail: [scopes.length ? `missing ${scopes.join(', ')}` : null, c.detail].filter(Boolean).join(' · ') || null,
      needed_by: unchecked ? null : roleNeeding(c.name, kinds),
      ...(unchecked ? { unchecked: true } : {}),
    };
  });
  const lacking = checks.filter((c) => !c.ok && c.needed_by);
  if (!r.ok) {
    return {
      ok: false,
      summary: capitalFirst(r.error ?? (r.reachable ? 'the test failed' : 'not reachable')),
      checks,
      tested_at: r.tested_at,
      ...(r.not_tested ? { not_tested: true } : {}),
    };
  }
  const warnings = r.warnings?.length ? { warnings: r.warnings } : {};
  if (lacking.length) {
    return {
      ok: false,
      summary: `Reachable, but it cannot ${lacking.map((c) => `${c.name} (${c.needed_by})`).join(', ')}`,
      checks,
      tested_at: r.tested_at,
      ...warnings,
    };
  }
  const parts = ['Works'];
  if (r.version) parts.push(`version ${r.version}`);
  if (r.identity) parts.push(`as ${r.identity}`);
  if (r.missing_scopes.length) parts.push(`not needed but missing: ${r.missing_scopes.join(', ')}`);
  return {
    ok: true,
    summary: parts.join(' · '),
    checks,
    tested_at: r.tested_at,
    ...warnings,
  };
}

/**
 * A repo's "Test access": `git ls-remote` with what runs use, then push rights and merge_to's branch protection
 * (VM-2184). Read, push and merge are what the git role needs; a push the remote refuses or a protected merge_to the
 * user may not push to fails it. A push the check could not tell, or a protection it could not read, is no check.
 */
export function fromRepoAccess(r: RepoAccessResult): ConnectionResult {
  if (r.error) {
    return {
      ok: false,
      summary: capitalFirst(r.error.message.replace(/[.]?$/, '.')),
      // The line already says why: no second reason under the pill.
      checks: [{ name: 'read', ok: false, detail: null, needed_by: 'git' }],
      tested_at: null,
    };
  }
  const checks: ConnectionCheck[] = [{ name: 'read', ok: true, detail: null, needed_by: 'git' }];
  const write = r.write;
  const prot = r.protection;
  if (write?.state === 'ok' || write?.state === 'refused') {
    checks.push({ name: 'push', ok: write.state === 'ok', detail: null, needed_by: 'git' });
  }
  const blocked = prot?.state === 'blocked' && !r.ok;
  if (prot?.state === 'blocked' || prot?.state === 'protected' || prot?.state === 'open') {
    checks.push({ name: 'merge', ok: !blocked, detail: null, needed_by: 'git' });
  }
  const branches = `the remote lists ${r.heads} branch${r.heads === 1 ? '' : 'es'}`;
  const refusal = write?.state === 'refused' ? write.message : blocked ? prot.message : null;
  if (refusal)
    return { ok: false, summary: capitalFirst(`read ok · ${refusal}`.replace(/[.]?$/, '.')), checks, tested_at: null };
  return {
    ok: r.ok,
    summary: write?.state === 'ok' ? `Access ok: read and push · ${branches}.` : `Access ok: ${branches}.`,
    checks,
    tested_at: null,
  };
}

/**
 * An MCP server's check on the connected nodes: it passes when every node that could check it listed its tools; none
 * could (VM-3083, no run image of the server's project) = not tested.
 */
export function fromMcpChecks(list: McpCheckList): ConnectionResult {
  const checks: ConnectionCheck[] = list.checks.map((c) => ({
    name: c.node_name,
    ok: c.ok,
    detail: c.ok ? `${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}` : c.error,
    // Runs get a server that is not checkable on a node all the same.
    ...(!c.ok && c.checkable === false ? { needed_by: null, unchecked: true } : { needed_by: 'runs' }),
  }));
  const failed = checks.filter((c) => !c.ok && !c.unchecked);
  const works = checks.filter((c) => c.ok);
  const latest =
    list.checks
      .map((c) => c.checked_at)
      .sort()
      .at(-1) ?? null;
  if (!checks.length) return { ok: false, summary: 'No node checked it', checks, tested_at: latest };
  if (failed.length) {
    return {
      ok: false,
      summary: `Failed on ${failed.map((c) => c.name).join(', ')}${failed[0]!.detail ? `: ${failed[0]!.detail}` : ''}`,
      checks,
      tested_at: latest,
    };
  }
  if (!works.length) {
    const summary = `Not checkable on ${checks.map((c) => c.name).join(', ')}: no run image of the project there yet`;
    return { ok: false, not_tested: true, summary, checks, tested_at: latest };
  }
  const tools = Math.max(...list.checks.map((c) => c.tools.length));
  return {
    ok: true,
    summary: `Works on ${works.length} node${works.length === 1 ? '' : 's'} · ${tools} tool${tools === 1 ? '' : 's'}`,
    checks,
    tested_at: latest,
  };
}

/** A failed call of the test itself (refused, offline): a failed result with the error. */
export function fromError(message: string): ConnectionResult {
  return { ok: false, summary: capitalFirst(message), checks: [], tested_at: null };
}

/**
 * The scopes a provider's refusal names (VM-2187): Gitea/Forgejo answer 403 `token does not have at least one of
 * required scope(s): [read:organization]`; others say `missing scope(s): a, b`. Empty when the error is no scope error:
 * then it is a reachability or credential problem.
 */
export function missingScopesOf(error: string | null | undefined): string[] {
  if (!error) return [];
  const gitea = /required scope\(s\)[^[]*\[([^\]]*)\]/.exec(error);
  const generic = /missing scopes?:? ([\w:., -]+)/i.exec(error);
  const list = gitea?.[1] ?? generic?.[1] ?? '';
  return list
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter((x) => /^[\w:.-]+$/.test(x) && x.length > 1);
}

/** The dialog's primary label: `Add` / `Save`, or `Add anyway` / `Save anyway` after a failed test of this draft. */
export function anywayLabel(base: string, failed: boolean): string {
  return failed ? `${base} anyway` : base;
}
