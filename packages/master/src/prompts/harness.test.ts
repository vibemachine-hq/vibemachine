// Harness prompts (task 44): every `vibem` command they teach exists with those options, the SPEC §16 checklist is
// covered per mode, the size stays within budget, and seeding upgrades only unedited defaults.
import { HARNESS_PROMPTS } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../../../cli/src/commands/index.js';
import { optionsOf } from '../../../cli/src/command.js';
import { memoryDb } from '../../test/db.js';
import { HARNESS_DEFAULTS, HARNESS_PREVIOUS, estimateTokens, harnessHash } from './harness.js';
import { PromptService } from './service.js';

/** `vibem …` spans in backticks, alternatives (`get|set`) expanded. */
function vibemCalls(text: string): string[][] {
  const calls: string[][] = [];
  for (const m of text.matchAll(/`vibem ([^`]+)`/g)) {
    const words = m[1]!.split(/\s+/);
    const alt = words.findIndex((w) => w.includes('|') && !w.startsWith('<'));
    if (alt >= 0) for (const w of words[alt]!.split('|')) calls.push(words.with(alt, w));
    else calls.push(words);
  }
  return calls;
}

function resolve(words: string[]) {
  let best: (typeof COMMANDS)[number] | undefined;
  for (const c of COMMANDS) {
    if (c.path.every((p, i) => words[i] === p) && c.path.length > (best?.path.length ?? 0)) best = c;
  }
  return best;
}

describe('harness prompts (task 44)', () => {
  it('teach only vibem commands and options that exist', () => {
    const seen = new Set<string>();
    for (const name of HARNESS_PROMPTS) {
      for (const words of vibemCalls(HARNESS_DEFAULTS[name])) {
        const cmd = resolve(words);
        expect(cmd, `${name}: vibem ${words.join(' ')}`).toBeDefined();
        seen.add(cmd!.path.join(' '));
        const opts = optionsOf(cmd!);
        const shorts = new Set(Object.values(opts).flatMap((o) => (o.short ? [o.short] : [])));
        for (const w of words.slice(cmd!.path.length)) {
          if (!w.startsWith('-')) continue;
          const flag = w.replace(/=.*$/, '');
          const known = flag.startsWith('--') ? flag.slice(2) in opts : shorts.has(flag.slice(1));
          expect(known, `${name}: ${flag} of vibem ${cmd!.path.join(' ')}`).toBe(true);
        }
      }
    }
    // The run protocol's core commands are all taught.
    for (const c of [
      'next',
      'handoff',
      'assume',
      'ask',
      'task review',
      'task verify',
      'task reject',
      'approve-request',
      'summary',
    ]) {
      expect(seen).toContain(c);
    }
  });

  it('cover the SPEC §16 lessons per mode', () => {
    const runModes = ['dev', 'test', 'merge'] as const;
    for (const mode of runModes) {
      const p = HARNESS_DEFAULTS[mode];
      expect(p, mode).toMatch(/fresh session per run/);
      expect(p, mode).toMatch(/Commit after every meaningful step/);
      expect(p, mode).toMatch(/handoff/);
      expect(p, mode).toMatch(/Never idle, never repeat checks that cannot change/);
      expect(p, mode).toMatch(/wait on a PID/);
      expect(p, mode).toMatch(/pgrep -f/);
      expect(p, mode).toMatch(/memory limit/);
      expect(p, mode).toMatch(/tear test stacks down/);
      expect(p, mode).not.toMatch(/PROGRESS\.md|\.legacyagent|Task Master/);
    }
    expect(HARNESS_DEFAULTS.dev).toMatch(/tests covering your\s+change/);
    expect(HARNESS_DEFAULTS.dev).toMatch(/full quality gate once before you finish/);
    expect(HARNESS_DEFAULTS.dev).toMatch(/Never verify your own tasks/);
    expect(HARNESS_DEFAULTS.test).toMatch(/full test suites/);
    for (const mode of ['dev', 'test'] as const) {
      expect(HARNESS_DEFAULTS[mode]).toMatch(/real browser/);
      expect(HARNESS_DEFAULTS[mode]).toMatch(/1280 px and 390 px/);
      expect(HARNESS_DEFAULTS[mode]).toMatch(/look at it like a demanding user/);
    }
  });

  it('stay within their token budget (recorded in SPEC §6.3)', () => {
    const tokens = Object.fromEntries(HARNESS_PROMPTS.map((n) => [n, estimateTokens(HARNESS_DEFAULTS[n])]));
    expect(tokens.dev).toBeLessThanOrEqual(1600);
    expect(tokens.test).toBeLessThanOrEqual(1600);
    expect(tokens.merge).toBeLessThanOrEqual(1300);
    expect(tokens.controller).toBeLessThanOrEqual(500);
  });

  it('seeding creates missing prompts and upgrades only unedited earlier defaults', () => {
    const db = memoryDb();
    const prompts = new PromptService({ db });
    const repo = db.repos.prompts;
    repo.put({ project_id: null, name: 'dev', body: 'an old default', author: 'system' });
    repo.put({ project_id: null, name: 'test', body: 'my own test prompt', author: 'owner' });
    const previous = { ...HARNESS_PREVIOUS, dev: [harnessHash('an old default')] };
    expect(prompts.seedHarness(previous).sort()).toEqual(['controller', 'dev', 'merge']);
    expect(repo.getByName(null, 'dev')).toMatchObject({ body: HARNESS_DEFAULTS.dev, version: 2 });
    expect(repo.versions(repo.getByName(null, 'dev')!.id)[0]!.diff).toMatch(/^\+# Development run|^-/m);
    expect(repo.getByName(null, 'test')).toMatchObject({ body: 'my own test prompt', version: 1 });
    expect(repo.getByName(null, 'merge')).toMatchObject({ body: HARNESS_DEFAULTS.merge, version: 1 });
    // Idempotent.
    expect(prompts.seedHarness(previous)).toEqual([]);
  });

  it('list the current defaults among the upgradable fingerprints (so the next change still upgrades them)', () => {
    for (const name of HARNESS_PROMPTS) {
      expect(HARNESS_PREVIOUS[name], `${name}: add '${harnessHash(HARNESS_DEFAULTS[name])}'`).toContain(
        harnessHash(HARNESS_DEFAULTS[name]),
      );
    }
  });
});
