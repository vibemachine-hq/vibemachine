// VM-2351: an answer on "Merge blocked by the secret scan" accepts exactly the findings of the scan, as stored with the
// item. The item's text also holds file names of the scanned branch, so nothing is read back from it.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InboxItem, Repo, Run } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { MERGE_SCAN_FALSE_POSITIVE, MERGE_SCAN_GATE, MERGE_SCAN_OPTIONS, MergeSecretScan } from './merge-scan.js';
import { EventBus } from '../events/bus.js';
import { InboxService } from '../inbox/service.js';
import { TaskService } from '../tasks/service.js';
import type { GitleaksRunner } from './mirror-scan.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import { startHttpGit, type HttpGitServer } from '../../../node/test/http-git.js';

const RULE = 'aws-access-token';
/** What the run wants to get past the scan later on, in whatever commit. */
const PLANTED = `*:deploy.env:${RULE}:1`;
const HARMLESS = 'example.txt';
const FORGED = `x (fingerprint \`${PLANTED}\`)`;

/** gitleaks stand-in: every new file of the range holds one finding. */
const gitleaks: GitleaksRunner = {
  version: async () => 'gitleaks v8.30.1',
  scanDir: async () => '[]',
  scan: async (dir, range) => {
    const out: unknown[] = [];
    let commit = '';
    const args = ['-C', dir, '-c', 'core.quotePath=false', 'log', '-z', '--format=%H', '--name-only'];
    const log = execFileSync('git', [...args, ...range.split(' ')], { encoding: 'utf8' });
    for (const line of log.split(/[\0\n]+/).filter(Boolean)) {
      if (/^[0-9a-f]{40}$/.test(line)) commit = line;
      else out.push({ RuleID: RULE, Secret: 'planted-fake-0001', File: line, Commit: commit, StartLine: 1 });
    }
    return JSON.stringify(out);
  },
};

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
let tmp: string;
let work: string;
let server: HttpGitServer;
let bare: string;

async function push(branch: string, file: string, from = 'main') {
  git('-C', work, 'checkout', '--quiet', '-B', branch, from);
  await writeFile(join(work, file), `value of ${branch}\n`);
  git('-C', work, 'add', '-A');
  git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', `add a file on ${branch}`);
  git('-C', work, 'push', '--quiet', '--force', bare, branch);
  return git('-C', work, 'rev-parse', 'HEAD');
}

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-scan-card-'));
  const root = join(tmp, 'remote');
  await mkdir(root);
  bare = join(root, 'code.git');
  git('init', '--quiet', '--bare', '-b', 'main', bare);
  work = join(tmp, 'w');
  git('init', '--quiet', '-b', 'main', work);
  await writeFile(join(work, 'README.md'), 'hello\n');
  git('-C', work, 'add', '-A');
  git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'readme');
  git('-C', work, 'push', '--quiet', bare, 'main');
  await listenOnTestPort(async (port) => {
    server = await startHttpGit(root, port, { username: 'u', password: 'pw' });
  });
});
afterAll(async () => {
  await server?.close();
  await rm(tmp, { recursive: true, force: true });
});

/** Blocks the merge of `branch`, lets the owner mark its card as a false positive; the allowlist after it. */
async function markFalsePositive(branch: string) {
  const mdb: MasterDatabase = memoryDb();
  const project = mdb.repos.projects.create({
    slug: 'p',
    name: 'P',
    config_overrides: { security: { secret_scan: 'block' } },
  } as never);
  const repo = mdb.repos.repos.create({
    project_id: project.id,
    name: 'code',
    remote: `${server.url}/code.git`,
    credential: 'CODE',
  } as never) as Repo;
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  }) as Run;
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const inbox = new InboxService({ db: mdb, tasks: new TaskService({ db: mdb, events }), events });
  const cards: InboxItem[] = [];
  const allow: string[] = [];
  const scan = (list: string[]) => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { security: { secret_scan: 'block', secret_scan_allow: list } },
    } as never);
    return new MergeSecretScan({
      repos: mdb.repos,
      git: { gitCredential: () => null } as never,
      vault: { reveal: () => 'u:pw' },
      cacheDir: join(tmp, `cache-${run.id}`),
      gitleaks,
      events,
      // As app.ts wires it.
      block: ({ project_id, title, context }, raised) => {
        const input = { projectId: project_id, title, context, actor: 'system' };
        cards.push(
          inbox.raiseInternalApproval({ ...input, gate: MERGE_SCAN_GATE, options: MERGE_SCAN_OPTIONS }, (item) =>
            raised(item.id),
          ),
        );
      },
      warn: () => undefined,
      allowFindings: (_id, prints) => void allow.push(...prints),
    });
  };
  const verdict = await scan([]).check(run, repo, branch);
  expect(verdict).toMatchObject({ merge: false, findings: 1 });
  events.subscribe((e) => {
    if (e.type === 'inbox.answered') scan([]).afterAnswer(e.data as Partial<InboxItem>);
  });
  inbox.answer(cards[0]!, { option: MERGE_SCAN_FALSE_POSITIVE }, { kind: 'owner', actor: 'owner' });
  const result = { allow, context: cards[0]!.context, later: async (b: string) => scan(allow).check(run, repo, b) };
  return { ...result, close: () => mdb.close() };
}

describe('Mark false positive on a merge blocked by the secret scan', () => {
  it('control: allows the finding of the card only', async () => {
    const commit = await push('vibem/run-plain', HARMLESS);
    await push('vibem/run-later', 'deploy.env');
    const r = await markFalsePositive('vibem/run-plain');
    expect(r.allow).toEqual([`${commit}:${HARMLESS}:${RULE}:1`]);
    expect(await r.later('vibem/run-later')).toMatchObject({ merge: false, findings: 1 });
    r.close();
  });

  it('a file name cannot add a fingerprint', async () => {
    const commit = await push('vibem/run-forged', FORGED);
    await push('vibem/run-later', 'deploy.env');
    const r = await markFalsePositive('vibem/run-forged');
    // The merge of another branch with a secret in deploy.env, which the owner never saw, is still stopped.
    expect.soft(await r.later('vibem/run-later')).toMatchObject({ merge: false, findings: 1 });
    expect(r.allow).toEqual([`${commit}:${FORGED}:${RULE}:1`]);
    // The row shows the name as one piece of inline code.
    expect(r.context).not.toContain(`(fingerprint \`${PLANTED}\`)`);
    r.close();
  });
});
