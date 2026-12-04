// Environments UI (task 405): the card's state from the last deployment, commit lines, form checks before saving.
import { describe, expect, it } from 'vitest';
import {
  busyReason,
  commitsLine,
  deploySource,
  envState,
  checksText,
  formProblem,
  healthBody,
  parseChecks,
  healthTitle,
  parseVars,
  redeployable,
  sourceLabel,
  targetSuggestions,
  varsText,
} from './EnvironmentsSection.js';

describe('environments (task 405)', () => {
  it('names the state of an environment after its last deployment', () => {
    expect(envState(undefined).label).toBe('never deployed');
    expect(envState({ status: 'succeeded' })).toEqual({ label: 'healthy', tone: 'green' });
    expect(envState({ status: 'failed' }).tone).toBe('red');
    expect(envState({ status: 'pending_approval' }).label).toBe('waits for approval');
    expect(envState({ status: 'running' }).label).toBe('deploying');
  });

  it('shortens commits per repo', () => {
    expect(commitsLine({ workspace: 'a3f9c2e81b7d', web: '0123456789' })).toBe('workspace@a3f9c2e web@0123456');
    expect(commitsLine({})).toBe('');
  });

  it('says what keeps the form from saving', () => {
    const ok = { name: 'staging', url: 'https://s.example.com', health: '', timeout: '' };
    expect(formProblem(ok)).toBeNull();
    expect(formProblem({ ...ok, name: 'Staging' })).toMatch(/lower-case/);
    expect(formProblem({ ...ok, url: 'not-a-url' })).toMatch(/URL must start/);
    expect(formProblem({ ...ok, health: 'ftp://x' })).toMatch(/Health check URL/);
    expect(formProblem({ ...ok, timeout: '500' })).toMatch(/1–120/);
  });
});

describe('health of a save and of a deployment (VM-258)', () => {
  const checks = [{ kind: 'command' as const, command: 'docker compose ps' }];
  it('a save keeps the node checks and the URL settings it does not edit', () => {
    expect(healthBody('', null)).toBeNull();
    expect(healthBody('http://a/h', null)).toEqual({ url: 'http://a/h' });
    expect(healthBody('', { checks })).toEqual({ checks });
    expect(healthBody('http://a/h', { url: 'http://a/h', expect_status: 204, timeout_seconds: 90, checks })).toEqual({
      url: 'http://a/h',
      expect_status: 204,
      timeout_seconds: 90,
      checks,
    });
    expect(healthBody('http://b/h', { url: 'http://a/h', expect_status: 204, checks })).toEqual({
      url: 'http://b/h',
      checks,
    });
  });
  it('a save takes the checks the form gives (VM-334), none drops them', () => {
    expect(healthBody('', { checks }, [])).toBeNull();
    expect(healthBody('http://a/h', { checks }, [])).toEqual({ url: 'http://a/h' });
    const http = [{ kind: 'http' as const, url: 'http://127.0.0.1/h' }];
    expect(healthBody('', null, http)).toEqual({ checks: http });
  });
  it('one tooltip line per result', () => {
    expect(
      healthTitle([
        { by: 'node', kind: 'http', target: 'http://127.0.0.1:3100/h', ok: true, detail: 'HTTP 200', duration_ms: 8 },
        { by: 'master', kind: 'http', target: 'http://dev/h', ok: false, detail: 'HTTP 502', duration_ms: 60000 },
      ]),
    ).toBe('✓ node http http://127.0.0.1:3100/h: HTTP 200 (8 ms)\n✗ master http http://dev/h: HTTP 502 (60000 ms)');
  });
});

describe('environment variables in the form (VM-259)', () => {
  it('round-trips NAME=value lines; refuses malformed and reserved names', () => {
    expect(varsText({ APP_MODE: 'prod', URL: 'a=b' })).toBe('APP_MODE=prod\nURL=a=b');
    expect(parseVars('APP_MODE=prod\n\n# note\nURL=a=b\n')).toEqual({ vars: { APP_MODE: 'prod', URL: 'a=b' } });
    expect(parseVars('')).toEqual({ vars: {} });
    expect(parseVars('lower=x')).toEqual({ error: 'Variables, line 1: expected NAME=value' });
    expect(parseVars('A=1\nDOCKER_HOST=x')).toEqual({
      error: 'Variables, line 2: DOCKER_HOST is reserved (VIBEM_*, GIT_*, DOCKER_*)',
    });
  });
});

describe('node deploy target in the form (VM-301)', () => {
  const ok = { name: 'prod', url: '', health: '', timeout: '' };
  it('accepts an empty or well-formed target and refuses others', () => {
    expect(formProblem({ ...ok, target: '' })).toBeNull();
    expect(formProblem({ ...ok, target: 'web-prod2' })).toBeNull();
    expect(formProblem({ ...ok, target: '2web' })).toMatch(/^Target:/);
    expect(formProblem({ ...ok, target: 'web_prod' })).toMatch(/^Target:/);
    expect(formProblem({ ...ok, target: `a${'b'.repeat(32)}` })).toMatch(/^Target:/);
  });
  it('suggests the targets connected nodes declare, unique and sorted', () => {
    expect(
      targetSuggestions([
        { deploy_targets: { names: ['web', 'api'], refused: [] } },
        { deploy_targets: null },
        { deploy_targets: { names: ['api', 'db'], refused: [] } },
      ] as never),
    ).toEqual(['api', 'db', 'web']);
    expect(targetSuggestions([])).toEqual([]);
  });

  it('labels what a deployment deployed (VM-316)', () => {
    expect(sourceLabel(null)).toBe('heads');
    expect(sourceLabel({ branch: 'feature/checkout' })).toBe('branch feature/checkout');
    expect(sourceLabel({ tag: 'v1.4.0' })).toBe('tag v1.4.0');
    expect(sourceLabel({ commit: { workspace: 'a3f9c2e81b7d', web: '0123456789' } })).toBe(
      'commits workspace@a3f9c2e web@0123456',
    );
    expect(sourceLabel({ deployment: '01M8AAAAAAAAAAAAAAAAABCDEF' })).toBe('redeploy of …ABCDEF');
    expect(sourceLabel({ deployment: '01M8AAAAAAAAAAAAAAAAABCDEF' }, '01M8AAAAAAAAAAAAAAAAABCDEF')).toBe(
      'rollback to …ABCDEF',
    );
    expect(sourceLabel({ external: { artifact: 'shop:1.4' } })).toBe('external shop:1.4');
    expect(sourceLabel({ external: {} })).toBe('external');
  });

  it('turns the deploy dialog into the API source, or says what is wrong (VM-316)', () => {
    const f = { kind: 'heads' as const, ref: '', commits: {}, deployment: '' };
    expect(deploySource(f)).toEqual({});
    expect(deploySource({ ...f, kind: 'branch', ref: ' feature/a-very-long-branch-name ' })).toEqual({
      source: { branch: 'feature/a-very-long-branch-name' },
    });
    expect(deploySource({ ...f, kind: 'tag', ref: 'v1.4.0' })).toEqual({ source: { tag: 'v1.4.0' } });
    expect(deploySource({ ...f, kind: 'branch', ref: '' })).toEqual({ error: 'Branch: name one.' });
    for (const bad of ['-rf', 'a..b', 'x.lock', 'dir/', 'end.', 'sp ace']) {
      expect(deploySource({ ...f, kind: 'tag', ref: bad })).toHaveProperty('error');
    }
    expect(deploySource({ ...f, kind: 'commit', commits: { workspace: ' A3F9C2E ', web: '' } })).toEqual({
      source: { commit: { workspace: 'a3f9c2e' } },
    });
    expect(deploySource({ ...f, kind: 'commit', commits: { web: '' } })).toEqual({
      error: 'Commits: give a commit for at least one repo.',
    });
    expect(deploySource({ ...f, kind: 'commit', commits: { web: 'xyz1234' } })).toEqual({
      error: 'web: expected a commit id (7–64 hex digits).',
    });
    expect(deploySource({ ...f, kind: 'deployment', deployment: '01M8X' })).toEqual({
      source: { deployment: '01M8X' },
    });
    expect(deploySource({ ...f, kind: 'deployment' })).toHaveProperty('error');
  });

  it('offers a redeploy only of finished deployments that recorded commits (VM-316)', () => {
    expect(redeployable({ status: 'succeeded', commits: { workspace: 'a3f9c2e' } })).toBe(true);
    expect(redeployable({ status: 'failed', commits: { workspace: 'a3f9c2e' } })).toBe(true);
    expect(redeployable({ status: 'failed', commits: {} })).toBe(false);
    expect(redeployable({ status: 'running', commits: { workspace: 'a3f9c2e' } })).toBe(false);
  });
});

describe('node checks in the form (VM-334)', () => {
  const current = [
    { kind: 'http' as const, url: 'http://127.0.0.1:8080/h', expect_status: 204, timeout_seconds: 30 },
    { kind: 'command' as const, command: 'docker compose ps' },
  ];
  it('one line per check, a URL or a command', () => {
    expect(checksText(undefined)).toBe('');
    expect(checksText(current)).toBe('http://127.0.0.1:8080/h\ndocker compose ps');
  });
  it('parses lines back, keeping the settings of unchanged checks', () => {
    expect(parseChecks('', current)).toEqual({ checks: [] });
    expect(parseChecks(checksText(current), current)).toEqual({ checks: current });
    expect(parseChecks('  https://x.example.com/h \n\ncurl -f http://web/h', undefined)).toEqual({
      checks: [
        { kind: 'http', url: 'https://x.example.com/h' },
        { kind: 'command', command: 'curl -f http://web/h' },
      ],
    });
  });
  it('names the first problem', () => {
    expect(parseChecks('http://a b', undefined)).toEqual({ error: expect.stringMatching(/line 1: a URL/) });
    expect(parseChecks(Array.from({ length: 11 }, (_, i) => `true ${i}`).join('\n'), undefined)).toEqual({
      error: 'Node checks: at most 10',
    });
    expect(parseChecks(`ok\n${'x'.repeat(4001)}`, undefined)).toEqual({ error: expect.stringMatching(/line 2/) });
  });
});

describe('deploy button reason (VM-620)', () => {
  it('a deploy waiting for approval says so; queued and running are in progress; ended ones block nothing', () => {
    const env = { name: 'prod' };
    expect(busyReason(env, { status: 'pending_approval' })).toBe(
      'A deploy of prod waits for your approval in the inbox.',
    );
    expect(busyReason(env, { status: 'running' })).toBe('A deployment of prod is in progress; deploy when it ends.');
    expect(busyReason(env, { status: 'queued' })).toMatch(/in progress/);
    expect(busyReason(env, { status: 'succeeded' })).toBeNull();
    expect(busyReason(env, undefined)).toBeNull();
  });
});
