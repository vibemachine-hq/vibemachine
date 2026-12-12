// Model scorecard card (VM-1659): the summary line, the profile rows and the card with its data.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ModelScore, ModelScorecard } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ModelScorecardCard, scoreRow, scorecardKey, scorecardSummary } from './ModelScorecard.js';

const empty: ModelScorecard = {
  since: '2026-11-12T00:00:00.000Z',
  until: '2026-12-12T00:00:00.000Z',
  days: 30,
  min_verdicts: 30,
  rows: [],
  findings: [],
};
const score: ModelScore = {
  mode: 'test',
  model: 'claude-sonnet-5-5',
  effort: 'low',
  runs: 12,
  failed: 1,
  median_cost_usd: 0.4,
  window_share: 0.021,
  verdicts: 40,
  rejected: 4,
  rejection_rate: 0.1,
  reopened: 1,
  reopen_rate: 0.028,
};
const finding = {
  mode: 'test',
  cheaper: { model: 'claude-sonnet-5-5', effort: 'low' },
  reference: { model: 'claude-opus-5-5', effort: 'low' },
  verdicts: 40,
  cost_ratio: 0.13,
  text: 'test: claude-sonnet-5-5 low rejects as often as claude-opus-5-5 low',
};

describe('model scorecard card', () => {
  it('summarises findings first, else the profiles', () => {
    expect(scorecardSummary(empty)).toBe('no ended work runs');
    expect(scorecardSummary({ ...empty, rows: [score] })).toBe('1 profile · comparisons need 30 verdicts each');
    expect(scorecardSummary({ ...empty, rows: [score], findings: [finding] })).toBe(finding.text);
    expect(scorecardSummary({ ...empty, rows: [score], findings: [finding, finding] })).toBe(
      `${finding.text} · 1 more`,
    );
  });

  it('writes a profile row', () => {
    expect(scoreRow(score)).toEqual({
      label: 'test · claude-sonnet-5-5 low',
      value: '12 runs, 1 failed · median $0.40 (2.1 % of 5 h) · rejected 10 % of 40 · reopened 3 %',
    });
    expect(
      scoreRow({ ...score, runs: 1, failed: 0, window_share: null, median_cost_usd: null, verdicts: 0 }).value,
    ).toBe('1 run · median — · no verdicts');
  });

  it('renders collapsed with the summary', () => {
    const c = new QueryClient();
    c.setQueryData(scorecardKey('P'), { ...empty, rows: [score], findings: [finding] });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <ModelScorecardCard projectId="P" />
      </QueryClientProvider>,
    );
    expect(html).toContain('Models · last 30 days');
    expect(html).toContain(finding.text);
    expect(html).toContain('aria-expanded="false"');
  });
});
