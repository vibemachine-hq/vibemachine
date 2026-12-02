// Environments UI (task 405): the card's state from the last deployment, commit lines, form checks before saving.
import { describe, expect, it } from 'vitest';
import {
  commitsLine,
  envState,
  formProblem,
  healthBody,
  healthTitle,
  parseVars,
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
});
