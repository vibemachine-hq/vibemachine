// Harness prompts (task 44): every `vibem` command they teach exists with those options, the SPEC §16 checklist is
// covered per mode, the size stays within budget, and seeding upgrades only unedited defaults.
import { HARNESS_PROMPTS } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../../../cli/src/commands/index.js';
import { optionsOf } from '../../../cli/src/command.js';
import { memoryDb } from '../../test/db.js';
import { GLOBAL_CONTROLLER_HARNESS } from '../runs/global-controller.js';
import { BUILTIN_SKILLS } from '../skills/builtin.js';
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
  it('interactive sessions ask for credentials through a chat request, never in plain text (VM-1078)', () => {
    const setup = BUILTIN_SKILLS.find((sk) => sk.name === 'project-setup')!.content;
    for (const [name, text] of [
      ['controller', HARNESS_DEFAULTS.controller],
      ['global controller', GLOBAL_CONTROLLER_HARNESS],
      ['chat', HARNESS_DEFAULTS.chat],
      ['project-setup skill', setup],
    ] as const) {
      const flat = text.replace(/\s+/g, ' ');
      expect(flat, name).toContain(`vibem chat request secret '{"name":`);
      expect(flat, name).toMatch(/only (?:its|the) name/);
      expect(flat, name).toMatch(/never (?:ask|pasted)[^.]* chat/i);
    }
  });

  it('teach only vibem commands and options that exist', () => {
    const seen = new Set<string>();
    const prompts: [string, string][] = [
      ...HARNESS_PROMPTS.map((n) => [n, HARNESS_DEFAULTS[n]] as [string, string]),
      ['global controller', GLOBAL_CONTROLLER_HARNESS],
    ];
    for (const [name, body] of prompts) {
      for (const words of vibemCalls(body)) {
        const cmd = resolve(words);
        expect(cmd, `${name}: vibem ${words.join(' ')}`).toBeDefined();
        seen.add(cmd!.path.join(' '));
        const opts = optionsOf(cmd!);
        const shorts = new Set(Object.values(opts).flatMap((o) => (o.short ? [o.short] : [])));
        for (const w of words.slice(cmd!.path.length)) {
          if (w === '--') break; // the rest is the command's operand (e.g. `vibem diag inspect … -- journalctl`)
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
      // VM-1044: no parallel duplicate test runs (5 overlapping e2e/vitest commands starved a node, VM-1030).
      expect(p, mode).toMatch(/One test command at a time \(stop the last one first\)/);
      expect(p, mode).toMatch(/completion notification/);
      expect(p, mode).toMatch(/vibem run\|node\|job wait/);
      expect(p, mode).toMatch(/pgrep -f/);
      expect(p, mode).toMatch(/memory limit/);
      expect(p, mode).toMatch(/tear test stacks down/);
      expect(p, mode).not.toMatch(/PROGRESS\.md|Task Master/);
    }
    expect(HARNESS_DEFAULTS.dev).toMatch(/tests covering your\s+change/);
    // VM-1031 (owner 2026-12-06): dev runs verify what they changed; the gate and e2e are the test runs' job.
    expect(HARNESS_DEFAULTS.dev).toMatch(/The full quality gate and e2e\/Playwright\s+tests are the test runs' job/);
    expect(HARNESS_DEFAULTS.dev).toMatch(/which e2e\s+specs the test run should cover/);
    expect(HARNESS_DEFAULTS.dev).toMatch(/Never verify your own tasks/);
    expect(HARNESS_DEFAULTS.test).toMatch(/full test suites/);
    for (const mode of ['dev', 'test'] as const) {
      expect(HARNESS_DEFAULTS[mode]).toMatch(/real browser/);
      expect(HARNESS_DEFAULTS[mode]).toMatch(/1280 px and 390 px/);
      expect(HARNESS_DEFAULTS[mode]).toMatch(/look at it like a demanding user/);
    }
  });

  it('tell the controllers what they can and cannot do (VM-75)', () => {
    const p = HARNESS_DEFAULTS.controller;
    expect(p).toMatch(/^## What you can and cannot do$/m);
    expect(p).toMatch(/source: controller/);
    expect(p).toMatch(/`vibem task reopen <KEY>`/);
    expect(p).toMatch(/`vibem task unready <KEY>`/);
    expect(p).toMatch(/depends_on/);
    expect(p).toMatch(/added by the owner/);
    expect(p).toMatch(/`vibem repo show <name>`/);
    expect(p).toMatch(/Pushes\*\*: only your own session branch/);
    expect(p).toMatch(/vibem task attach/);
    // VM-344: any status with a reason, relayed owner requests as source owner, removing a wrong attachment.
    for (const body of [p, GLOBAL_CONTROLLER_HARNESS]) {
      expect(body).toMatch(/`vibem task set <KEY>\s+--status ready -m "<why>"`/);
      expect(body).toMatch(/`--source owner`/);
      expect(body).toMatch(/`vibem artifact\s+rm <id>`/);
    }
    expect(p).toMatch(/in their language.*English/s);
    const g = GLOBAL_CONTROLLER_HARNESS;
    for (const re of [/source: controller/, /`vibem task reopen <KEY>`/, /depends_on/, /in their language.*English/s]) {
      expect(g).toMatch(re);
    }
    // Generic: nothing about a particular git provider or a pre-attachments workaround.
    for (const body of [p, g]) expect(body).not.toMatch(/gitea|github|gitlab|admin token|VM-\d+|artifact add/i);
  });

  it('controllers: the CLI is primary, real command names, no curl/JSON parsing/sleep loops (VM-814, snapshot)', () => {
    for (const [name, body] of [
      ['controller', HARNESS_DEFAULTS.controller],
      ['global controller', GLOBAL_CONTROLLER_HARNESS],
    ] as const) {
      expect(body, name).toMatch(/`vibem` CLI is your primary\s+interface/);
      expect(body, name).toMatch(/MCP tools are[^.]*long[^.]*(task|structured)/s);
      expect(body, name).not.toMatch(/or the vibem MCP tools/);
      for (const cmd of [
        '`vibem run scheduler`',
        '`vibem pause-point ls',
        '`vibem history revert`',
        '`vibem run log <id>`',
        '`vibem task ls -q <text>`',
        '`vibem task ls --status ready,backlog`',
        '`vibem inbox answer <id> <option> -m "<why>"`',
        '`-d @<file>`',
        '`-d -`',
        '`--field <name>`',
        '`vibem run wait`',
      ]) {
        expect(body, `${name}: ${cmd}`).toContain(cmd);
      }
      expect(body, name).toMatch(/No curl to the API, no python\/node parsing of `--json`/);
      expect(body, name).toMatch(/no sleep loops/);
      expect(body, name).toMatchSnapshot(name);
    }
    // parallel.* is opened by allow_all (config/service.ts ALLOW_ALL_PATHS), not the owner's alone.
    const owners = /\*\*The owner's\*\*:([^\n]|\n {2})*/.exec(GLOBAL_CONTROLLER_HARNESS)![0];
    expect(owners).not.toContain('parallel.*');
    expect(GLOBAL_CONTROLLER_HARNESS).toMatch(/`parallel\.\*`[^.]*yours while the owner's\s+`allow_all` is on/);
    expect(HARNESS_DEFAULTS.controller).toMatch(/`parallel\.\*`[^)]*\)[^.]*yours only while[^.]*`allow_all`/s);
  });

  it('global controller: finding and filing VibeMachine bugs, and who creates join tokens (VM-890)', () => {
    const g = GLOBAL_CONTROLLER_HARNESS;
    const section = /^## Finding and filing VibeMachine bugs$([\s\S]*?)^## /m.exec(g)?.[1] ?? '';
    expect(section).not.toBe('');
    expect(section).toContain('`file-bug` skill');
    expect(section).toMatch(/Source of any project, read-only/);
    // VM-1427: tasks from owner requests come from what is visible; no required code step.
    expect(section.replace(/\s+/g, ' ')).toContain(
      "Tasks from the owner's requests: write the problem, the wanted behaviour and acceptance from what you can see " +
        '(CLI, UI, logs, ids, run transcripts). Do not clone or read the code to locate it; the run on the task does ' +
        'that. Read code only to diagnose a failure whose cause you cannot find otherwise.',
    );
    expect(section).not.toContain('the code behind it');
    expect(section).toContain('`vibem repo ls -p <slug>`');
    // VM-926: the real clone/fetch commands, no `--help` hedge, and one source paragraph in the whole harness.
    expect(section).toMatch(/`vibem repo clone -p <slug> <repo>\s+\/var\/tmp\/src\/<slug>-<repo>`/);
    expect(section).toContain('`vibem repo fetch --dir <dir>`');
    expect(section).not.toMatch(/--help` on the repo group/);
    expect(g.match(/vibem repo clone/g)).toHaveLength(1);
    expect(section).toContain('`vibem task similar "<draft title>" -p <slug>`');
    expect(section).toContain('`vibem search "<words>" --open --any -p <slug>`');
    expect(section).toContain('`-d @<file>`');
    expect(section).toContain('`vibem task attach -p <slug> <KEY> <file>`');
    // VM-437: the global controller creates join and provision tokens; the value goes to the owner's inbox.
    const block = (label: string) => new RegExp(`\\*\\*${label}\\*\\*:([^\\n]|\\n {2})*`).exec(g)![0];
    expect(block("The owner's")).not.toMatch(/join|provision/);
    expect(block("Yours, like the owner's")).toMatch(
      /join and provision tokens[^.]*`vibem node token create`[^.]*`vibem node provision`[^.]*value goes to the owner's inbox, never to you/s,
    );
  });

  it('controllers: deploys and commands on servers are pipelines, planned with the skill (VM-992)', () => {
    for (const [name, body] of [
      ['controller', HARNESS_DEFAULTS.controller],
      ['global controller', GLOBAL_CONTROLLER_HARNESS],
    ] as const) {
      const flat = body.replace(/\s+/g, ' ');
      expect(flat, name).toMatch(/Deploys and commands on servers[^.]*are pipelines \(`vibem pipeline ls/);
      expect(flat, name).toContain('`pipeline-planning` skill');
    }
  });

  it('work runs file controller requests with a cause and are told what each means (task VM-888)', () => {
    for (const mode of ['dev', 'test', 'merge', 'research', 'design'] as const) {
      const body = HARNESS_DEFAULTS[mode];
      expect(body, mode).toMatch(/`vibem controller request "<what>" -d "<why>"\s+--cause <c>`/);
      expect(body, mode).toMatch(
        /missing_right = you should be able to, platform = a VibeMachine bug\s+or gap, decision, config, other/,
      );
    }
  });

  it("say that subtasks join their parent's lane and to check task show before a lane request (VM-1046)", () => {
    for (const mode of ['dev', 'test'] as const) {
      const body = HARNESS_DEFAULTS[mode];
      expect(body, mode).toMatch(/Subtasks join their parent's lane by themselves/);
      expect(body, mode).toMatch(/`vibem task show` prints a\s+task's lane: check it before a lane request/);
    }
  });

  it('stay within their token budget (recorded in SPEC §6.3)', () => {
    const tokens = Object.fromEntries(HARNESS_PROMPTS.map((n) => [n, estimateTokens(HARNESS_DEFAULTS[n])]));
    expect(tokens.dev).toBeLessThanOrEqual(2130); // VM-1662: owner checks need run evidence; VM-1604: review merges per task (exit 3, --no-merge); VM-1310: fake test values marked; VM-1309: guard_exceeded refuses one call; VM-1074: read state before asking; VM-1046: subtasks join the parent's lane; VM-1031: verification scope, no gate/e2e; VM-927: one question per ask; VM-879: task notes line; VM-882/885/887: notice, release, followup; VM-888: request cause
    expect(tokens.test).toBeLessThanOrEqual(1940); // VM-1662: owner checks need run evidence; VM-1606: a pass verifies its work cycle; VM-1602: projects without a web UI skip browser checks; VM-1437: the gate's default e2e selection; VM-1310: fake test values marked; VM-1309: guard_exceeded line; VM-1074: read state before asking; VM-1046: lane line; VM-879: task notes line; VM-882/887: notices, follow-ups; VM-888: request cause
    expect(tokens.merge).toBeLessThanOrEqual(1590); // VM-1310: fake test values marked; VM-1309: guard_exceeded line; VM-1074: read state before asking; VM-1046: lane line; VM-879: task notes line; VM-882/887: notices, follow-ups; VM-888: request cause
    expect(tokens.controller).toBeLessThanOrEqual(1295); // VM-1413: follow-up ls/rm; VM-992: pipelines; VM-927: one question per inbox card; VM-996/998/999/1000: chat windows; VM-1078: credentials; VM-1001: progress cards; VM-1002: follow-ups; VM-1003: tables and charts
  });

  it('seeding creates missing prompts and upgrades only unedited earlier defaults', () => {
    const db = memoryDb();
    const prompts = new PromptService({ db });
    const repo = db.repos.prompts;
    repo.put({ project_id: null, name: 'dev', body: 'an old default', author: 'system' });
    repo.put({ project_id: null, name: 'test', body: 'my own test prompt', author: 'owner' });
    const previous = { ...HARNESS_PREVIOUS, dev: [harnessHash('an old default')] };
    expect(prompts.seedHarness(previous).sort()).toEqual(['chat', 'controller', 'design', 'dev', 'merge', 'research']);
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
