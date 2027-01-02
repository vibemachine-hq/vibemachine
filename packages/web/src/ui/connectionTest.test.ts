// Test connection results (VM-2186): role capabilities decide, every setup test maps to one shape.
import type { IntegrationTestResult, McpCheckList, RepoAccessResult } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  anywayLabel,
  fromError,
  fromIntegrationTest,
  fromMcpChecks,
  fromRepoAccess,
  missingScopesOf,
  roleNeeding,
} from './connectionTest.js';

const at = '2026-12-21T10:00:00.000Z';
const cap = (name: string, ok = true, missing: string[] = [], detail: string | null = null) => ({
  name,
  ok,
  missing_scopes: missing,
  detail,
});
const result = (over: Partial<IntegrationTestResult>): IntegrationTestResult => ({
  ok: true,
  reachable: true,
  version: '1.22.0',
  identity: 'vibem-bot',
  capabilities: [],
  missing_scopes: [],
  error: null,
  tested_at: at,
  ...over,
});

describe('fromIntegrationTest (VM-2186)', () => {
  it('a read-only git token fails: push and merge are what the git role needs', () => {
    const r = fromIntegrationTest(
      result({
        capabilities: [cap('repos.read'), cap('push', false, ['write:repository']), cap('merge', false, [])],
        missing_scopes: ['write:repository'],
      }),
      ['git'],
    );
    expect(r.ok).toBe(false);
    expect(r.summary).toBe('Reachable, but it cannot push (git), merge (git)');
    expect(r.checks.find((c) => c.name === 'push')).toEqual({
      name: 'push',
      ok: false,
      detail: 'missing write:repository',
      needed_by: 'git',
    });
    expect(r.checks.find((c) => c.name === 'repos.read')?.needed_by).toBeNull();
  });

  it('keeps the warnings of a passing test (VM-3176)', () => {
    const warnings = ['the server gives http://forge.local as its clone address'];
    expect(fromIntegrationTest(result({ warnings }), ['git'])).toMatchObject({ ok: true, warnings });
    expect(fromIntegrationTest(result({}), ['git']).warnings).toBeUndefined();
  });

  it('a capability no role needs does not fail the test; it is named as missing', () => {
    const r = fromIntegrationTest(
      result({
        capabilities: [cap('push'), cap('merge'), cap('machine_account', false, [], 'needs a site-admin token')],
        missing_scopes: ['sudo'],
      }),
      ['git'],
    );
    expect(r.ok).toBe(true);
    expect(r.summary).toBe('Works · version 1.22.0 · as vibem-bot · not needed but missing: sudo');
  });

  it('notify needs send, registry needs pull and push; a refused test keeps its error', () => {
    expect(fromIntegrationTest(result({ capabilities: [cap('send', false, ['write:alerts'])] }), ['notify']).ok).toBe(
      false,
    );
    expect(roleNeeding('registry.pull', ['registry'])).toBe('registry');
    expect(roleNeeding('send', ['git'])).toBeNull();
    const refused = fromIntegrationTest(
      result({ ok: false, error: 'the provider refused the token (401)', capabilities: [] }),
      ['git'],
    );
    expect(refused).toMatchObject({ ok: false, summary: 'The provider refused the token (401)' });
    expect(fromIntegrationTest(result({ ok: false, reachable: false, error: null }), ['git']).summary).toBe(
      'Not reachable',
    );
  });
});

describe('fromIntegrationTest of a tracker (VM-2700)', () => {
  const noKey = [
    cap('issues.read', false, [], 'no project key set (setting project)'),
    cap('webhooks', false, [], 'not used: the issues are polled'),
  ];

  it('a tracker that can read no issues fails with the reason; what it does not use fails nothing', () => {
    const r = fromIntegrationTest(result({ capabilities: noKey }), ['tracker']);
    expect(r).toMatchObject({ ok: false, summary: 'Reachable, but it cannot issues.read (tracker)' });
    expect(r.checks).toMatchObject([
      { name: 'issues.read', needed_by: 'tracker', detail: 'no project key set (setting project)' },
      { name: 'webhooks', needed_by: null },
    ]);
  });

  it('the issues of a git host are optional', () => {
    const caps = [cap('push'), cap('merge'), cap('issues.read', false, ['read:issue'])];
    expect(fromIntegrationTest(result({ capabilities: caps }), ['git', 'tracker']).ok).toBe(true);
  });
});

describe('fromIntegrationTest of a registry (VM-2191)', () => {
  it('a push the test could not try fails no role; a missing pull token fails pull with its words', () => {
    const unchecked = fromIntegrationTest(
      result({
        capabilities: [
          cap('registry.pull', true),
          { ...cap('registry.push', false), detail: 'not checked: the registry answered 404 to an upload to vibem/x' },
        ],
      }),
      ['registry'],
    );
    expect(unchecked.ok).toBe(true);
    expect(unchecked.checks[1]).toMatchObject({ name: 'registry.push', ok: false, needed_by: null, unchecked: true });
    const noPull = fromIntegrationTest(
      result({
        capabilities: [
          {
            ...cap('registry.pull', false, ['pull token']),
            detail: 'nodes will not be able to pull: add a pull token',
          },
          {
            ...cap('registry.push', true),
            detail: 'checked: an upload to vibem/vibem-push-probe was accepted (cancelled)',
          },
        ],
      }),
      ['registry'],
    );
    expect(noPull.ok).toBe(false);
    expect(noPull.summary).toBe('Reachable, but it cannot registry.pull (registry)');
    expect(noPull.checks[0]!.detail).toBe('nodes will not be able to pull: add a pull token');
  });
});

describe('fromRepoAccess, fromMcpChecks, fromError (VM-2186)', () => {
  const access: RepoAccessResult = {
    ok: true,
    remote: 'https://git.example.com/acme/app.git',
    transport: 'http',
    key: null,
    heads: 1,
    error: null,
    host_key: null,
    write: null,
    protection: null,
  };
  it('repo access: ok names the branches, a failure its reason as a sentence', () => {
    expect(fromRepoAccess(access)).toMatchObject({ ok: true, summary: 'Access ok: the remote lists 1 branch.' });
    expect(
      fromRepoAccess({ ...access, ok: false, heads: 0, error: { code: 'auth_failed', message: 'the remote refused' } }),
    ).toMatchObject({ ok: false, summary: 'The remote refused.' });
  });
  it('repo access: push and merge are git checks; a refused push or a blocked merge_to fails it (VM-2184)', () => {
    const refused = fromRepoAccess({
      ...access,
      ok: false,
      write: { state: 'refused', message: 'push refused (403): the credential cannot write' },
    });
    expect(refused.ok).toBe(false);
    expect(refused.summary).toBe('Read ok · push refused (403): the credential cannot write.');
    expect(refused.checks.map((c) => [c.name, c.ok])).toEqual([
      ['read', true],
      ['push', false],
    ]);
    const blocked = fromRepoAccess({
      ...access,
      ok: false,
      write: { state: 'ok', message: 'push ok' },
      protection: { provider: 'gitea', branch: 'main', state: 'blocked', message: 'main is protected' },
    });
    expect(blocked).toMatchObject({ ok: false, summary: 'Read ok · main is protected.' });
    expect(blocked.checks.find((c) => c.name === 'merge')).toMatchObject({ ok: false, needed_by: 'git' });
    const unknown = fromRepoAccess({ ...access, write: { state: 'unknown', message: 'push not checked' } });
    expect(unknown).toMatchObject({ ok: true, summary: 'Access ok: the remote lists 1 branch.' });
    expect(unknown.checks.map((c) => c.name)).toEqual(['read']);
  });
  it('mcp: passes when every node listed its tools, names the failing nodes otherwise', () => {
    const node = (name: string, ok: boolean, tools: string[], error: string | null = null) => ({
      name: 'docs',
      node_id: '01JNODE0000000000000000001',
      node_name: name,
      ok,
      checkable: true,
      tools,
      schema_tokens: 100,
      ms: 5,
      error,
      skipped_env: [],
      checked_at: at,
    });
    const list = (checks: ReturnType<typeof node>[]): McpCheckList => ({ name: 'docs', checks });
    expect(fromMcpChecks(list([node('a', true, ['x', 'y'])]))).toMatchObject({
      ok: true,
      summary: 'Works on 1 node · 2 tools',
    });
    expect(fromMcpChecks(list([node('a', true, ['x']), node('b', false, [], 'spawn ENOENT')]))).toMatchObject({
      ok: false,
      summary: 'Failed on b: spawn ENOENT',
    });
    expect(fromMcpChecks(list([])).ok).toBe(false);
    // Not checkable on a node (VM-3083) is no failure.
    const cannot = { ...node('b', false, [], 'not checkable here: …'), checkable: false };
    expect(fromMcpChecks(list([node('a', true, ['x']), cannot]))).toMatchObject({
      ok: true,
      summary: 'Works on 1 node · 1 tool',
    });
    expect(fromMcpChecks(list([cannot]))).toMatchObject({ ok: false, not_tested: true });
  });
  it('a failed call is a failed result; a failed draft turns Add into Add anyway', () => {
    expect(fromError('network down')).toEqual({ ok: false, summary: 'Network down', checks: [], tested_at: null });
    expect(anywayLabel('Add', true)).toBe('Add anyway');
    expect(anywayLabel('Save', false)).toBe('Save');
  });
});

describe('missingScopesOf (VM-2187)', () => {
  it('reads the scopes of a Gitea/Forgejo refusal and a generic one; other errors name none', () => {
    expect(
      missingScopesOf(
        'Gitea refused GET /orgs/vibem-it (403): token does not have at least one of required scope(s): [read:organization]',
      ),
    ).toEqual(['read:organization']);
    expect(missingScopesOf('missing scopes: write:repository, read:user')).toEqual(['write:repository', 'read:user']);
    expect(missingScopesOf('connect ECONNREFUSED 192.0.2.1:3000')).toEqual([]);
    expect(missingScopesOf(null)).toEqual([]);
  });
});
