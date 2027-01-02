/**
 * Publish steps (VM-3119) against real smart-HTTP remotes: the "node" runs the real export script with `sh` in a
 * checkout directory and hands the bundle back; the scan uses a gitleaks stand-in that flags `leak.txt`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PipelineStep, Repo } from '@vibem/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startHttpGit, type HttpGitServer } from '../../../../node/test/http-git.js';
import { memoryDb } from '../../../test/db.js';
import { stepContext, type TestStepContext } from '../../../test/pipeline-step-context.js';
import { listenOnTestPort } from '../../../test/ports.js';
import type { MasterDatabase } from '../../db/index.js';
import type { GitleaksRunner } from '../../git/mirror-scan.js';
import { credentialArgs, hostGitExec } from '../../git/mirrors.js';
import { PublishTarget } from './publish.js';

const gitleaks: GitleaksRunner = {
  version: async () => 'gitleaks v8.30.1',
  scanDir: async () => '[]',
  scan: async (dir, range) => {
    const out = execFileSync('git', ['-C', dir, 'log', '--format=%H', '--name-only', ...range.split(' ')], {
      encoding: 'utf8',
    });
    const Commit = out.split('\n')[0];
    return JSON.stringify(
      out.includes('leak.txt')
        ? [{ RuleID: 'aws-access-token', Secret: 'AKIA-planted-fake-0001', File: 'leak.txt', Commit, StartLine: 1 }]
        : [],
    );
  },
};

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const AUTHOR = { name: 'Release Bot', email: 'release@example.com' };
type Settings = NonNullable<PipelineStep['target']['publish']>;

let tmp: string;
let root: string;
let server: HttpGitServer;
let db: MasterDatabase;
let projectId: string;
let repo: Repo;
let bare: string;
let checkout: string;
let files: Map<string, Buffer>;
let kept: { name: string; text: string }[];
let target: PublishTarget;
/** git commands the master ran. */
let commands: string[][];
let n = 0;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-publish-test-'));
  root = join(tmp, 'remote');
  mkdirSync(root);
  await listenOnTestPort(async (port) => {
    server = await startHttpGit(root, port, { username: 'u', password: 'pw' });
  });
});
afterAll(async () => {
  await server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  n++;
  bare = join(root, `out${n}.git`);
  git('init', '--quiet', '--bare', '-b', 'main', bare);
  git('-C', bare, 'config', 'http.receivepack', 'true');
  checkout = join(tmp, `checkout${n}`);
  db = memoryDb();
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
  repo = db.repos.repos.create({
    project_id: projectId,
    name: 'public',
    remote: `${server.url}/out${n}.git`,
    merge_to: 'main',
  } as never) as Repo;
  files = new Map();
  kept = [];
  commands = [];
  target = new PublishTarget({
    repos: db.repos,
    cacheDir: join(tmp, `cache${n}`),
    gitleaks,
    exec: (args, env, signal) => {
      commands.push([...args]);
      return hostGitExec(args, env, signal);
    },
    scan: () => ({ scan_allow: [], denied_paths: ['*.pem'] }),
    now: () => Date.parse('2027-01-02T10:00:00Z'),
    access: (_repo, fn) => {
      const c = credentialArgs({ username: 'u', password: 'pw' });
      return fn(c.args, c.env);
    },
    files: {
      read: async (id) =>
        (async function* () {
          yield files.get(id)!;
        })(),
      remove: async (id) => void files.delete(id),
      keep: async ({ name, text }) => `diff-${kept.push({ name, text })}`,
    },
    node: {
      runOnNode: async (ctx, _on, extra) => {
        const res = spawnSync('sh', ['-c', `exec 2>&1\n${extra!.command!.script}`], {
          cwd: checkout,
          encoding: 'utf8',
          env: { PATH: process.env.PATH, HOME: tmp, ...ctx.env, ...extra!.env },
        });
        ctx.log(res.stdout);
        if (res.status !== 0) return { exit_code: res.status ?? 1 };
        const id = `bundle-${files.size}`;
        files.set(id, readFileSync(join(checkout, extra!.collect!)));
        return { exit_code: 0, file: { artifact_id: id } as never };
      },
    },
  });
  source({ 'port/README.md': 'hello\n', 'notes.md': 'internal\n' });
});
afterEach(() => db.close());

function source(tree: Record<string, string>) {
  rmSync(checkout, { recursive: true, force: true });
  mkdirSync(checkout, { recursive: true });
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
}

let runs = 0;
function start(
  over: Partial<Settings> = {},
  run: string | null = 'cp -r port/. "$VIBEM_EXPORT_DIR"',
  opts: Parameters<typeof stepContext>[1] = {},
): TestStepContext {
  const step = {
    name: 'publish',
    target: { publish: { to: 'public', author: AUTHOR, ...over } },
    ...(run === null ? {} : { run }),
  } as PipelineStep;
  return stepContext(step, {
    ...opts,
    run: { id: `01JRUN${String(++runs).padStart(20, '0')}`, project_id: projectId, ...opts.run },
  });
}
const approve = (ctx: TestStepContext) => target.approved(ctx.run.id, 'publish');
async function publish(ctx: TestStepContext) {
  const asked = await target.run(ctx);
  expect(asked.hold, `${asked.error ?? ''}\n${ctx.logged()}`).toBeDefined();
  approve(ctx);
  return target.run(ctx);
}
const head = (ref = 'main') => git('-C', bare, 'rev-parse', '--verify', ref);
const empty = () => git('-C', bare, 'for-each-ref') === '';
/** Someone else's commit on the destination. */
function foreign(file: string, subject: string): string {
  const work = mkdtempSync(join(tmp, 'w-'));
  git('clone', '--quiet', bare, work);
  git('-C', work, 'checkout', '--quiet', '-B', 'main');
  writeFileSync(join(work, file), 'theirs\n');
  git('-C', work, 'add', '-A');
  git('-C', work, '-c', 'user.name=Someone', '-c', 'user.email=s@example.com', 'commit', '--quiet', '-m', subject);
  git('-C', work, 'push', '--quiet', 'origin', 'main');
  return head();
}

describe('publish steps (VM-3119)', () => {
  it('asks with the diff, pushes only the approved commit, and the next publish goes on top', async () => {
    const message = 'Release 1\n\nNotes.\nCo-authored-by: X <x@example.com>';
    const first = start({ message: '{{vars.message}}' }, undefined, { env: { message } });
    const asked = await target.run(first);
    expect(asked.hold!.title).toBe('Publish to public main?');
    expect(asked.hold!.context).toContain('+hello');
    expect(asked.hold!.context).toContain('the branch does not exist yet');
    expect(asked.hold!.context).toContain('/api/v1/artifacts/diff-1/content');
    expect(kept[0]!.text).toContain('+++ b/README.md');
    expect(empty()).toBe(true);
    // Running it again without an approval (a restart) asks again and pushes nothing.
    expect((await target.run(first)).hold).toBeDefined();
    expect(empty()).toBe(true);

    approve(first);
    const done = await target.run(first);
    expect(done.exit_code).toBe(0);
    expect(done.output).toContain(`sha=${head()}\n`);
    expect(done.output).toContain('changed=true\n');
    const published = head();

    source({ 'port/README.md': 'hello again\n', 'port/sub/.gitignore': 'x\n', 'port/sub/x': 'kept\n' });
    const second = start();
    await publish(second);
    expect(git('-C', bare, 'rev-parse', 'main~1')).toBe(published);
    expect(git('-C', bare, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual([
      'README.md',
      'sub/.gitignore',
      'sub/x',
    ]);
    const log = git('-C', bare, 'log', '--format=%an <%ae>|%cn <%ce>|%B', 'main');
    const who = `${AUTHOR.name} <${AUTHOR.email}>`;
    expect(log).toBe(`${who}|${who}|Publish 2027-01-02\n\n${who}|${who}|Release 1\n\nNotes.`);
    expect(log.toLowerCase()).not.toContain('co-authored-by');
    expect(files.size).toBe(0);
    const pushes = commands.filter((c) => c.includes('push'));
    expect(pushes).toHaveLength(2);
    expect(pushes.flat().filter((a) => a.startsWith('+') || a.includes('force'))).toEqual([]);
  });

  it('publishes a folder as it is, without a command; an empty or missing one fails', async () => {
    expect((await publish(start({ dir: 'port' }, null))).exit_code).toBe(0);
    expect(git('-C', bare, 'ls-tree', '--name-only', 'main')).toBe('README.md');
    expect((await target.run(start({ dir: 'nope' }, null))).exit_code).toBe(1);
    expect((await target.run(start({}, 'true'))).error).toContain('the export is empty');
  });

  it('a command that fails half-way publishes nothing', async () => {
    const res = await target.run(start({}, 'cp -r port/. "$VIBEM_EXPORT_DIR"\nfalse\necho on'));
    expect(res.exit_code).toBe(1);
    expect(res.hold).toBeUndefined();
  });

  it.each<[string, Record<string, string>, Partial<Settings>, string]>([
    ['a secret', { 'port/leak.txt': 'x' }, {}, 'aws-access-token'],
    ['a private address', { 'port/a.txt': 'see 10.0.1.5\n' }, {}, 'private address 10.0.1.5 in a.txt line 1'],
    ['a large file', { 'port/big': 'x'.repeat(1024 * 1024 + 1) }, { max_file_mb: 1 }, 'max-blob-size'],
    ['a denied path', { 'port/k.pem': 'x' }, {}, 'denied-path'],
    ['a vault secret', { 'port/a.txt': 'key tr0ub4dor\n' }, {}, 'a secret VibeMachine knows in a.txt line 1'],
  ])('%s in the export blocks it', async (_what, tree, over, error) => {
    source(tree);
    const ctx = start(over, undefined, { secrets: { KEY: 'tr0ub4dor' } }); // secret-scan: allow (fake)
    const res = await target.run(ctx);
    expect(res.exit_code).toBe(1);
    expect(res.hold).toBeUndefined();
    expect(res.error).toContain(error);
    expect(res.error).not.toContain('tr0ub4dor');
    // Not approvable either.
    approve(ctx);
    expect((await target.run(ctx)).exit_code).toBe(1);
    expect(empty()).toBe(true);
  });

  it('allow lets a finding pass by the fingerprint the log lists', async () => {
    source({ 'port/leak.txt': 'x', 'port/a.txt': '10.0.1.5\n' });
    const first = start();
    await target.run(first);
    const allow = [...first.logged().matchAll(/^finding: .*\[(.+)\]$/gm)].map((m) => m[1]!);
    expect(allow).toHaveLength(2);
    expect((await target.run(start({ allow }))).hold).toBeDefined();
  });

  it("the project's own check blocks; a secret in the message too", async () => {
    const res = await target.run(start({ check: 'test -f LICENSE' }));
    expect(res).toMatchObject({ exit_code: 97, error: "the project's check of the export failed" });
    expect((await target.run(start({ check: 'grep -q hello README.md' }))).hold).toBeDefined();
    const ctx = start({ message: 'key tr0ub4dor' }, undefined, { secrets: { KEY: 'tr0ub4dor' } }); // secret-scan: allow (fake)
    expect((await target.run(ctx)).error).toContain('the commit message holds a secret');
  });

  it('another git repo inside the export fails', async () => {
    const run =
      'cp -r port/. "$VIBEM_EXPORT_DIR"; cd "$VIBEM_EXPORT_DIR"; git init -q in; cd in; echo a > a; git add a; git -c user.name=t -c user.email=t@t commit -qm a';
    expect((await target.run(start({}, run))).error).toContain('another git repo ("in")');
  });

  it('commits VibeMachine did not make stop it; the owner may go on above them, and sees the diff after that', async () => {
    await publish(start());
    const theirs = foreign('fix.txt', 'a fix by hand');
    source({ 'port/README.md': 'two\n' });
    const ctx = start();
    const stop = await target.run(ctx);
    expect(stop.hold).toMatchObject({ approve: 'Go on above them' });
    expect(stop.hold!.context).toContain('1 commit(s)');
    expect(stop.hold!.context).toContain('Someone: a fix by hand');
    expect(ctx.logged()).not.toContain('vibem: exported');
    expect(head()).toBe(theirs);

    approve(ctx);
    const diff = await target.run(ctx);
    expect(diff.hold!.title).toBe('Publish to public main?');
    expect(diff.hold!.context).toContain('fix.txt');
    expect(head()).toBe(theirs);
    approve(ctx);
    expect((await target.run(ctx)).exit_code).toBe(0);
    expect(git('-C', bare, 'rev-parse', 'main~1')).toBe(theirs);
    // Its own commit is on top now: no question about them any more.
    source({ 'port/README.md': 'three\n' });
    expect((await target.run(start())).hold!.title).toBe('Publish to public main?');
  });

  it('a first publish to a branch with history asks too; more foreign commits after the answer ask again', async () => {
    foreign('a.txt', 'initial commit');
    const ctx = start();
    expect((await target.run(ctx)).hold!.approve).toBe('Go on above them');
    foreign('b.txt', 'one more');
    approve(ctx);
    expect((await target.run(ctx)).hold!.context).toContain('one more');
  });

  it('a destination that moved after the approval is not overwritten', async () => {
    await publish(start());
    source({ 'port/README.md': 'two\n' });
    const ctx = start();
    await target.run(ctx);
    const theirs = foreign('late.txt', 'a late one');
    approve(ctx);
    expect((await target.run(ctx)).hold!.approve).toBe('Go on above them');
    expect(head()).toBe(theirs);
  });

  it('a push whose answer was lost counts as done when the step runs again', async () => {
    const ctx = start({ tag: 'v1' });
    await target.run(ctx);
    approve(ctx);
    await target.run(ctx);
    const at = head();
    // As if the master had ended between the push and its record, before the tag.
    db.repos.pipelineRuns.setPublishState(ctx.run.id, 'publish', 'approved');
    git('-C', bare, 'tag', '-d', 'v1');
    const again = await target.run(ctx);
    expect(again.exit_code, again.error).toBe(0);
    expect([head(), head('v1')]).toEqual([at, at]);
  });

  it('tags the commit; a taken tag fails before anything happens; the same content publishes only a new tag', async () => {
    const tagged = start({ tag: '{{trigger.ref}}' }, undefined, {
      run: { trigger: { type: 'tag', event_seq: 1, ref: 'refs/tags/v1.0.0', sha: null, data: {} } } as never,
    });
    const res = await publish(tagged);
    expect(res.output).toContain('tag=v1.0.0\n');
    expect(head('v1.0.0')).toBe(head());
    expect(git('-C', bare, 'log', '-1', '--format=%s', 'main')).toBe('Publish v1.0.0');

    source({ 'port/README.md': 'two\n' });
    const taken = await target.run(start({ tag: 'v1.0.0' }));
    expect(taken).toMatchObject({ exit_code: 1, error: 'tag v1.0.0 exists already in public: nothing was published' });

    source({ 'port/README.md': 'hello\n' });
    const before = head();
    const nothing = await target.run(start());
    expect(nothing).toMatchObject({ exit_code: 0 });
    expect(nothing.end_run).toContain('nothing to publish');
    const only = start({ tag: 'v1.0.1' });
    expect((await target.run(only)).hold!.context).toContain('only the tag is new');
    approve(only);
    expect((await target.run(only)).output).toContain('changed=false\n');
    expect([head(), head('v1.0.1')]).toEqual([before, before]);
  });

  it('a tag taken after the approval is not moved', async () => {
    const ctx = start({ tag: 'v1' });
    await publish(start());
    source({ 'port/README.md': 'two\n' });
    await target.run(ctx);
    const old = head();
    git('-C', bare, 'tag', 'v1', old);
    approve(ctx);
    const res = await target.run(ctx);
    expect(res.exit_code).toBe(1);
    expect(res.error).toContain('tag v1 was created meanwhile');
    expect([head(), head('v1')]).toEqual([old, old]);
  });

  it('a diff too long for the card is cut there and whole in the file', async () => {
    source({ 'port/long.txt': `${'line of text\n'.repeat(5000)}the end\n` });
    const { hold } = await target.run(start());
    expect(hold!.context).toContain('The diff is cut here');
    expect(hold!.context.length).toBeLessThan(65_536);
    expect(kept[0]!.text).toContain('+the end');
  });

  it('dry run: the destination as it is now', async () => {
    const step = start().step;
    const check = async () => (await target.dryRun(step, { project_id: projectId } as never))[0]!;
    expect(await check()).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('the first publish creates it'),
    });
    foreign('a.txt', 'x');
    expect(await check()).toMatchObject({ status: 'warn', detail: expect.stringContaining('did not publish') });
  });
});
