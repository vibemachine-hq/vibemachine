// The live test card (VM-2845): never run, results, missing secrets, refused, failed, and the question before it.
import type { LiveSmokeReport, LiveSmokeResult } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { renderInMode } from '../../ui/renderModes.js';
import { NOT_ALLOWED } from '../settings/CheckAction.js';
import { SECRETS_KEY } from '../settings/GlobalSettings.js';
import {
  LIVE_SMOKE_KEY,
  LiveSmokeCard,
  LiveSmokeQuestion,
  LiveSmokeView,
  smokeRows,
  smokeSummary,
} from './LiveSmoke.js';

const none = () => undefined;
const result = (o: Partial<LiveSmokeResult>): LiveSmokeResult => ({
  provider: 'github',
  label: 'GitHub',
  status: 'ok',
  missing_secrets: [],
  identity: null,
  detail: null,
  error: null,
  ms: 10,
  ...o,
});
const report: LiveSmokeReport = {
  started_at: new Date().toISOString(),
  finished_at: new Date().toISOString(),
  actor: 'owner',
  ok: 1,
  failed: 1,
  skipped: 1,
  refused: 0,
  results: [
    result({ identity: 'smoke-bot' }),
    result({ provider: 'gitlab', label: 'GitLab.com', status: 'failed', error: 'HTTP 401' }),
    result({ provider: 'slack', label: 'Slack', status: 'skipped', missing_secrets: ['SMOKE_SLACK_TOKEN'] }),
  ],
};
const card = (last: LiveSmokeReport | null, names: string[], scope = 'owner') =>
  renderInMode(<LiveSmokeCard initialOpen />, 'expert', {
    seed: (c) => {
      c.setQueryData(ME_KEY, { authenticated: true, scope });
      c.setQueryData(LIVE_SMOKE_KEY, last);
      c.setQueryData(
        SECRETS_KEY,
        names.map((name) => ({ name })),
      );
    },
  });

describe('Live test', () => {
  it('empty: not run yet, says which tokens it checks and names the missing secrets', () => {
    const out = card(null, ['SMOKE_GITHUB_TOKEN']);
    expect(out).toContain('Not run since the master started.');
    expect(out).toContain('The tokens your integrations use are not part of it');
    expect(out).toContain('aria-label="Add SMOKE_SLACK_TOKEN"');
    expect(out).not.toContain('Add SMOKE_GITHUB_TOKEN');
  });

  it('filled: the last result per service; a token added since asks for another run', () => {
    expect(smokeSummary(report)).toMatch(/^1 failed · 1 ok · 1 without a token · /);
    const out = card(report, ['SMOKE_GITHUB_TOKEN', 'SMOKE_GITLAB_TOKEN', 'SMOKE_SLACK_TOKEN']);
    expect(out).toContain('smoke-bot');
    expect(out).toContain('HTTP 401');
    expect(out).toContain('token added');
    expect(out).not.toContain('Add SMOKE_SLACK_TOKEN');
    // The vault was not read: what the run missed.
    expect(smokeRows(report).find((r) => r.provider === 'slack')?.missing).toEqual(['SMOKE_SLACK_TOKEN']);
  });

  it('refused: the button is off with the reason, secrets are named without a link', () => {
    const out = card(null, [], 'project');
    expect(out).toContain(NOT_ALLOWED);
    expect(out).toMatch(/disabled=""[^>]*>Run live test…/);
    expect(out).toContain('SMOKE_SLACK_TOKEN');
    expect(out).not.toContain('aria-label="Add SMOKE_SLACK_TOKEN"');
  });

  it('error: why the run failed', () => {
    const view = { rows: smokeRows(null), summary: null, pending: false, refused: null, onRun: none, onAdd: none };
    const out = renderInMode(<LiveSmokeView {...view} error={new Error('a run is already in progress')} />, 'expert');
    expect(out).toContain('A run is already in progress');
  });

  it('the question says that the real services are called, and which', () => {
    const out = renderInMode(<LiveSmokeQuestion onClose={none} onRun={none} />, 'expert');
    expect(out).toContain('calls the real services');
    expect(out).toContain('Docker Hub');
    expect(out).toContain('spends no money');
  });
});
