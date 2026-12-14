// Similar decisions (VM-1765): shared meaningful words, titles counting double; at least two shared words and a score
// of 0.2; current decisions only, best first, at most 5.
import type { Memory } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { similarDecisions, similarity } from './similar.js';

let n = 0;
function entry(title: string, body = '', extra: Partial<Memory> = {}): Memory {
  n += 1;
  return {
    id: `01M9000000000000000000${String(n).padStart(4, '0')}`,
    version: 1,
    project_id: '01M90000000000000000000000',
    kind: 'decision',
    title,
    body,
    tags: [],
    task_ids: [],
    source: 'agent',
    created_at: `2026-12-${String(n % 28 || 1).padStart(2, '0')}T00:00:00.000Z`,
    superseded_by: null,
    stale_at: null,
    stale_reason: null,
    keep: false,
    until: null,
    until_task_id: null,
    lane_id: null,
    reviewed_at: null,
    ...extra,
  };
}

describe('similarity', () => {
  it('counts shared meaningful words, stop words and plural s left out, shared title words double', () => {
    expect(similarity(entry('Use the REST API'), entry('Use a REST API for sync'))).toEqual({ score: 1, shared: 3 });
    // "the", "for", "of" are no evidence.
    expect(similarity(entry('the state of the art'), entry('for the sake of art')).shared).toBe(1);
    expect(similarity(entry('Playlists sync'), entry('playlist sync')).shared).toBe(2);
    // A title word found only in the other's body counts once.
    const titleOnly = similarity(entry('Gemini deferred'), entry('Providers', 'Gemini deferred until later')).score;
    const bothTitles = similarity(entry('Gemini deferred'), entry('Gemini deferred until later')).score;
    expect(titleOnly).toBeLessThan(bothTitles);
    expect(similarity(entry(''), entry('anything')).score).toBe(0);
  });
});

describe('similarDecisions', () => {
  it('current decisions with two shared words and a score of 0.2, best first, at most the limit', () => {
    const fresh = entry('Test runs beside dev runs', 'parallel tests beside dev');
    const exclusive = entry('Test runs exclusive, test every 2 h', 'no test beside dev runs');
    const oneWord = entry('Dev container memory limit'); // only "dev" in common
    const loose = entry(
      'Runs',
      'test run notes: ' + Array.from({ length: 60 }, (_, i) => `word${i}`).join(' '), // many words: a low score
    );
    const superseded = entry('Test runs beside dev runs v0', '', { superseded_by: fresh.id });
    const stale = entry('Test runs beside dev runs old', '', { stale_at: '2026-12-01T00:00:00.000Z' });
    const fact = entry('Test runs beside dev runs fact', '', { kind: 'fact' });
    const out = similarDecisions(fresh, [fresh, exclusive, oneWord, loose, superseded, stale, fact]);
    expect(out.map((s) => s.id)).toEqual([exclusive.id]);
    expect(out[0]).toMatchObject({ title: exclusive.title, created_at: exclusive.created_at });

    const many = Array.from({ length: 8 }, (_, i) => entry(`Sync retries backoff ${i}`));
    expect(similarDecisions(entry('Sync retries backoff policy'), many)).toHaveLength(5);
    expect(similarDecisions(entry('Sync retries backoff policy'), many, 2)).toHaveLength(2);
  });
});
