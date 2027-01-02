// Test connection block (VM-2186): button, result line, role checks, stale hint, disabled reason.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { fromIntegrationTest, type ConnectionResult } from './connectionTest.js';
import { ConnectionResultView, TestConnection, type ConnectionTestState } from './TestConnection.js';

const html = (node: ReactNode) =>
  renderToString(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>)
    .replace(/<!-- -->/g, '')
    .replace(/&#x27;/g, "'");

const failed: ConnectionResult = {
  ok: false,
  summary: 'Reachable, but it cannot push (git)',
  checks: [
    { name: 'repos.read', ok: true, detail: null, needed_by: null },
    { name: 'push', ok: false, detail: 'missing write:repository', needed_by: 'git' },
    { name: 'machine_account', ok: false, detail: 'needs an admin token', needed_by: null },
  ],
  tested_at: null,
};
const state = (over: Partial<ConnectionTestState>): ConnectionTestState => ({
  test: () => undefined,
  pending: false,
  result: null,
  stale: false,
  failed: false,
  show: () => undefined,
  ...over,
});

describe('TestConnection (VM-2186)', () => {
  it('untested: the hint and the button; disabled shows why', () => {
    const out = html(<TestConnection state={state({})} hint="Checks the credential." />);
    expect(out).toContain('Checks the credential.');
    expect(out).toMatch(/<button[^>]*>Test connection<\/button>/);
    expect(out).not.toContain('connection-result');
    const off = html(
      <TestConnection state={state({})} hint="Checks." disabled disabledReason="Fill in the required fields." />,
    );
    expect(off).toContain('Fill in the required fields.');
    expect(off).toMatch(/<button[^>]*disabled=""[^>]*>Test connection<\/button>/);
  });

  it('a failed result: red line, the needed check in words, Test again; stale says so', () => {
    const out = html(<TestConnection state={state({ result: failed, failed: true })} hint="h" />);
    expect(out).toContain('Reachable, but it cannot push (git)');
    expect(out).toContain('text-red');
    expect(out).toMatch(/>push<\/span> \(git\): missing write:repository/);
    // A check no role needs is not listed as a reason.
    expect(out).not.toContain('needs an admin token<');
    expect(out).toMatch(/>Test again<\/button>/);
    const stale = html(<TestConnection state={state({ stale: true })} hint="h" />);
    expect(stale).toContain('Changed since the last test: test again.');
  });

  it('a passing test with a warning shows both, the warning in yellow (VM-3176)', () => {
    const result: ConnectionResult = { ok: true, summary: 'Works', checks: [], tested_at: null, warnings: ['set it'] };
    const out = html(<ConnectionResultView result={result} />);
    expect(out).toContain('text-green');
    expect(out).toMatch(/text-yellow[^>]*data-testid="connection-warning"/);
    expect(out).toContain('Set it');
  });

  it('a test that could not tell is neither green nor red and is no failure (VM-2703)', () => {
    const result = fromIntegrationTest(
      {
        ok: false,
        reachable: false,
        not_tested: true,
        version: null,
        identity: null,
        capabilities: [],
        missing_scopes: [],
        error: 'not tested: only a node can reach it',
        tested_at: '2026-12-23T10:00:00Z',
      },
      ['deploy'],
    );
    const out = html(<TestConnection state={state({ result })} hint="h" />);
    expect(out).toContain('Not tested: only a node can reach it');
    expect(out).not.toMatch(/text-red|text-green/);
  });

  it('the result view renders extra details and can leave the pills out', () => {
    const ok: ConnectionResult = {
      ok: true,
      summary: 'Works · as bot',
      checks: [{ name: 'node-a', ok: true, detail: null, needed_by: 'runs' }],
      tested_at: null,
    };
    const out = html(
      <ConnectionResultView result={ok} pills={false}>
        <span>extra detail</span>
      </ConnectionResultView>,
    );
    expect(out).toContain('Works · as bot');
    expect(out).toContain('text-green');
    expect(out).toContain('extra detail');
    expect(out).not.toContain('aria-label="Checks"');
  });
});

describe('ConnectionResultView of a check it could not try (VM-2191)', () => {
  it('shows "?" instead of "✕" and fails nothing', () => {
    const out = html(
      <ConnectionResultView
        result={{
          ok: true,
          summary: 'Works · as vibem',
          checks: [
            { name: 'registry.pull', ok: true, detail: null, needed_by: 'registry' },
            {
              name: 'registry.push',
              ok: false,
              detail: 'not checked: the registry answered 404',
              needed_by: null,
              unchecked: true,
            },
          ],
          tested_at: null,
        }}
      />,
    );
    expect(out).toContain('registry.push ?');
    expect(out).not.toContain('✕');
  });
});
