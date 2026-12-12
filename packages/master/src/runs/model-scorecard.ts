/**
 * Model scorecard (task VM-1659, proposal VM-1597 §3.5): per mode × model × effort, the runs that ended in a window,
 * failed runs, median cost, median share of the 5 h window, and how the work was judged — from stored runs and task
 * events only, sharing the cycle stats' repository (VM-1600). A verdict (a task verified or rejected) counts for the
 * test run that gave it and for the run whose review it judged (the task's latest `review` before it); a reopen counts
 * for the run whose review led to the verified task and for the test run that verified it. Reviews up to
 * {@link REVIEW_LOOKBACK_DAYS} before the window are looked at, so a verdict early in the window still finds its run.
 * Findings: a cheaper profile of a mode whose rejection rate is no worse than a dearer one's (within
 * {@link MATCH_TOLERANCE}) over at least `SCORECARD_MIN_VERDICTS` verdicts each.
 */
import { SCORECARD_MIN_VERDICTS, type ModelFinding, type ModelScore, type ModelScorecard } from '@vibem/shared';
import type { CycleStatsRepository, ScoredRunRow } from '../db/repositories/cycle-stats.js';

const DAY_MS = 86_400_000;
export const REVIEW_LOOKBACK_DAYS = 14;
/** A cheaper profile "rejects as often" when its rate is at most this much (absolute) above the dearer one's. */
export const MATCH_TOLERANCE = 0.01;
/** Only profiles that cost at most this share of the dearer one are worth naming. */
const CHEAPER_AT_MOST = 0.8;

const FAILED = new Set(['failed', 'lost']);

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const pct = (r: number) => `${(r * 100).toFixed(1)} %`;

interface Acc {
  score: ModelScore;
  costs: number[];
  shares: number[];
}

export function modelScorecard(
  repo: Pick<CycleStatsRepository, 'scoredRuns' | 'verdictEvents'>,
  projectId: string,
  opts: {
    days: number;
    until?: string | undefined;
    now: number;
    /** The measured 5 h capacity (USD) of an account now, null when unknown. */
    capacity?: (accountId: string) => number | null;
  },
): ModelScorecard {
  const untilMs = opts.until ? Date.parse(opts.until) : opts.now;
  const sinceMs = untilMs - opts.days * DAY_MS;
  const since = new Date(sinceMs).toISOString();
  const until = new Date(untilMs).toISOString();
  // Runs that ended up to the lookback before the window may have handed over work judged in the window.
  const lookback = new Date(sinceMs - REVIEW_LOOKBACK_DAYS * DAY_MS).toISOString();
  const runs = repo.scoredRuns(projectId, lookback, until);
  const byId = new Map(runs.map((r) => [r.id, r]));
  const profiles = new Map<string, Acc>();
  const capacities = new Map<string, number | null>();
  const accOf = (r: ScoredRunRow): Acc => {
    const key = `${r.mode}\u0000${r.model}\u0000${r.effort}`;
    let a = profiles.get(key);
    if (!a) {
      a = {
        score: {
          mode: r.mode,
          model: r.model,
          effort: r.effort,
          runs: 0,
          failed: 0,
          median_cost_usd: null,
          window_share: null,
          verdicts: 0,
          rejected: 0,
          rejection_rate: null,
          reopened: 0,
          reopen_rate: null,
        },
        costs: [],
        shares: [],
      };
      profiles.set(key, a);
    }
    return a;
  };
  const windowRuns = repo.scoredRuns(projectId, since, until);
  for (const r of windowRuns) {
    const a = accOf(r);
    a.score.runs += 1;
    if (FAILED.has(r.status)) a.score.failed += 1;
    if (typeof r.cost_usd === 'number') {
      a.costs.push(r.cost_usd);
      if (r.account_id && opts.capacity) {
        if (!capacities.has(r.account_id)) capacities.set(r.account_id, opts.capacity(r.account_id));
        const cap = capacities.get(r.account_id);
        if (cap && cap > 0) a.shares.push(r.cost_usd / cap);
      }
    }
  }
  const lastReview = new Map<string, string>();
  const lastVerify = new Map<string, string>();
  for (const e of repo.verdictEvents(projectId, lookback, until)) {
    const counted = e.ts >= since;
    if (e.action === 'review') {
      if (e.run_id) lastReview.set(e.task_id, e.run_id);
      continue;
    }
    const reviewed = lastReview.get(e.task_id);
    const reviewer = reviewed ? byId.get(reviewed) : undefined;
    if (e.action === 'verify' || e.action === 'reject') {
      const judge = e.run_id ? byId.get(e.run_id) : undefined;
      if (e.action === 'verify' && e.run_id) lastVerify.set(e.task_id, e.run_id);
      if (!counted) continue;
      const reject = e.action === 'reject';
      if (judge?.mode === 'test') {
        const a = accOf(judge);
        a.score.verdicts += 1;
        if (reject) a.score.rejected += 1;
      }
      if (reviewer && reviewer.id !== judge?.id) {
        const a = accOf(reviewer);
        a.score.verdicts += 1;
        if (reject) a.score.rejected += 1;
      }
      continue;
    }
    // A reopen of a verified task.
    if (!counted) continue;
    const verifier = lastVerify.get(e.task_id);
    const judge = verifier ? byId.get(verifier) : undefined;
    if (judge?.mode === 'test') accOf(judge).score.reopened += 1;
    if (reviewer && reviewer.id !== judge?.id) accOf(reviewer).score.reopened += 1;
  }
  const rows: ModelScore[] = [];
  for (const a of profiles.values()) {
    const s = a.score;
    s.median_cost_usd = median(a.costs);
    s.window_share = median(a.shares);
    s.rejection_rate = s.verdicts ? s.rejected / s.verdicts : null;
    const passed = s.verdicts - s.rejected;
    s.reopen_rate = passed > 0 ? Math.min(1, s.reopened / passed) : null;
    // Profiles seen only through verdicts on runs before the window still show (no runs in the window).
    rows.push(s);
  }
  rows.sort(
    (x, y) =>
      x.mode.localeCompare(y.mode) ||
      y.runs - x.runs ||
      x.model.localeCompare(y.model) ||
      x.effort.localeCompare(y.effort),
  );
  return {
    since,
    until,
    days: opts.days,
    min_verdicts: SCORECARD_MIN_VERDICTS,
    rows,
    findings: scorecardFindings(rows),
  };
}

/**
 * Cheaper profiles whose work is judged like a dearer one's (VM-1659): within a mode, both with at least
 * `SCORECARD_MIN_VERDICTS` verdicts and a median cost, the cheaper one at most {@link CHEAPER_AT_MOST} of the dearer
 * one's cost and a rejection rate at most {@link MATCH_TOLERANCE} above it. Each cheaper profile is named once, against
 * the dearest such reference.
 */
export function scorecardFindings(rows: readonly ModelScore[], min = SCORECARD_MIN_VERDICTS): ModelFinding[] {
  const out: ModelFinding[] = [];
  const judged = rows.filter((r) => r.verdicts >= min && r.median_cost_usd !== null && r.rejection_rate !== null);
  for (const cheap of judged) {
    const refs = judged
      .filter(
        (ref) =>
          ref.mode === cheap.mode &&
          ref !== cheap &&
          ref.median_cost_usd! > 0 &&
          cheap.median_cost_usd! <= ref.median_cost_usd! * CHEAPER_AT_MOST &&
          cheap.rejection_rate! <= ref.rejection_rate! + MATCH_TOLERANCE,
      )
      .sort((a, b) => b.median_cost_usd! - a.median_cost_usd!);
    const ref = refs[0];
    if (!ref) continue;
    const ratio = cheap.median_cost_usd! / ref.median_cost_usd!;
    out.push({
      mode: cheap.mode,
      cheaper: { model: cheap.model, effort: cheap.effort },
      reference: { model: ref.model, effort: ref.effort },
      verdicts: cheap.verdicts,
      cost_ratio: ratio,
      text:
        `${cheap.mode}: ${cheap.model} ${cheap.effort} rejects as often as ${ref.model} ${ref.effort} ` +
        `(${pct(cheap.rejection_rate!)} against ${pct(ref.rejection_rate!)} over ${cheap.verdicts} and ` +
        `${ref.verdicts} verdicts), at ${Math.round(ratio * 100)} % of the cost`,
    });
  }
  return out;
}
