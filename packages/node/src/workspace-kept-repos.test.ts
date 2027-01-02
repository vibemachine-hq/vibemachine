/**
 * VM-2474 (SPEC §6.1): a kept session (chat, controller, run kept on a limit) resumes with the repos it has. The master
 * sends the project's repos of today: one added since the session's first start is named in a note and nothing is cloned
 * for it, and one whose folder changed in the project stays where the session cloned it.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileBrowser } from './files.js';
import { WorkspaceManager, type PrepareInput, type WorkspaceRepo } from './workspace.js';

let tmp: string;
let wm: WorkspaceManager;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-salv-repo-'));
  wm = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/** A remote repo of the project; push_allow is empty as on projects whose runs push through the master's proxy. */
function repo(name: string, role: WorkspaceRepo['role']): WorkspaceRepo {
  const dir = join(tmp, 'remotes', name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'seed');
  return {
    name,
    role,
    remote: dir,
    path: role === 'workspace' ? '.' : name,
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    push_allow: [],
    push_deny: [],
  };
}
const branch = 'vibem/run-CHAT1';
const base = { projectSlug: 'shop', sessionId: 'CHAT1', branch };

/** A first start whose run cloned its repos itself (stand-in for the run image's clone step). */
async function clonedByRun(repos: WorkspaceRepo[]): Promise<PrepareInput> {
  const input: PrepareInput = {
    ...base,
    repos,
    clone: true,
    pushProxy: true,
    readProxy: 'http://master.example.com/git-proxy',
  };
  const ws = await wm.prepare(input);
  for (const r of ws.clone!.plan.repos) {
    git(tmp, 'clone', '-q', r.remote, r.dir);
    git(r.dir, 'checkout', '-q', '-B', branch);
  }
  await wm.afterClone(input, ws, {
    repos: ws.clone!.plan.repos.map((r) => ({ name: r.name, base: git(r.dir, 'rev-parse', 'HEAD') })),
    warnings: [],
  });
  return input;
}

/** A first start whose repos the node cloned. */
async function clonedByNode(repos: WorkspaceRepo[]): Promise<PrepareInput> {
  const input: PrepareInput = { ...base, repos, pushProxy: true, readProxy: 'http://master.example.com/git-proxy' };
  await wm.prepare(input);
  return input;
}

const ws = (...path: string[]) => join(tmp, 'nodes', 'shop', 'sessions', 'CHAT1', 'ws', ...path);
const pushUrl = (dir: string) => git(dir, 'config', '--local', 'remote.origin.pushurl');

for (const [who, start] of [
  ['the run', clonedByRun],
  ['the node', clonedByNode],
] as const) {
  describe(`a kept session whose repos ${who} cloned`, () => {
    it('control: resumes with the same repos, without a note', async () => {
      const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
      const kept = await wm.prepare(input);
      expect(kept.repos.map((r) => [r.name, r.dir])).toEqual([
        ['ws', ws()],
        ['api', ws('api')],
      ]);
      expect(kept.warnings).toEqual([]);
    });

    it('resumes again and again after a repo was added to the project, and says that it lacks it', async () => {
      const input = await start([repo('ws', 'workspace')]);
      writeFileSync(ws('notes.txt'), 'three days of notes\n');
      const now = { ...input, repos: [...input.repos, repo('api', 'code'), repo('docs', 'reference')] };
      for (let turn = 1; turn <= 2; turn++) {
        const kept = await wm.prepare(now);
        expect(kept.repos.map((r) => r.name)).toEqual(['ws']);
        expect(kept.clone).toBeUndefined();
        expect(kept.warnings).toEqual([
          expect.stringMatching(/^api: added to the project after this session started.*vibem repo clone api/),
          expect.stringMatching(/^docs: added to the project after this session started/),
        ]);
      }
      expect([existsSync(ws('api')), existsSync(ws('docs')), existsSync(ws('notes.txt'))]).toEqual([
        false,
        false,
        true,
      ]);
    });

    it('resumes after the folder of a repo changed in the project: it stays where it is', async () => {
      const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
      const moved = {
        ...input,
        repos: input.repos.map((r) => (r.name === 'api' ? { ...r, path: 'services/api' } : r)),
      };
      const kept = await wm.prepare(moved);
      expect(kept.repos.find((r) => r.name === 'api')).toMatchObject({ dir: ws('api'), branch, readonly: false });
      expect(kept.warnings).toEqual(['api: stays in api in this session; the project has it in services/api now']);
      const found = await new FileBrowser(join(tmp, 'nodes')).handle({
        op: 'tree',
        project_slug: 'shop',
        repo: { name: 'api', path: 'services/api' },
        source: { session: 'CHAT1' },
      });
      expect(JSON.stringify(found)).toContain('README.md');
    });

    it.each(['as recorded now', 'prepared before folders were recorded'])(
      'a repo renamed in the project keeps its clone and is still pushed (%s)',
      async (age) => {
        const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
        const file = join(tmp, 'nodes', 'shop', 'sessions', 'CHAT1', 'state.json');
        const state = JSON.parse(readFileSync(file, 'utf8')) as { repos: { path?: string; base: string }[] };
        expect(state.repos.map((r) => r.path)).toEqual(['.', 'api']);
        if (age !== 'as recorded now') {
          for (const r of state.repos) delete r.path;
          writeFileSync(file, JSON.stringify(state));
        }
        const repos = input.repos.map((r) => (r.name === 'api' ? { ...r, name: 'backend' } : r));
        const kept = await wm.prepare({ ...input, repos });
        expect(kept.warnings).toEqual([]);
        expect(kept.repos[1]).toMatchObject({
          name: 'backend',
          dir: ws('api'),
          branch,
          base: state.repos[1]!.base,
          readonly: false,
        });
        expect(pushUrl(ws('api'))).toBe('http://master.example.com/git-proxy/backend.git');
      },
    );

    it('resumes after the run deleted the folder of a repo, and leaves the workspace repo alone', async () => {
      const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
      rmSync(ws('api'), { recursive: true });
      mkdirSync(ws('api'));
      await wm.prepare(input);
      expect(pushUrl(ws())).toBe('http://master.example.com/git-proxy/ws.git');
    });

    // VM-2853: the node writes only the plain config file of the session's own repo.
    it.each([
      ['its config', ['api', '.git', 'config'], []],
      ['its folder', ['api'], ['.git', 'config']],
    ] as const)(
      'resumes with a note when %s is a link, and leaves what it points to alone',
      async (_what, at, rest) => {
        const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
        const other = join(tmp, 'other');
        renameSync(ws(...at), other);
        symlinkSync(other, ws(...at));
        const file = join(other, ...rest);
        git(tmp, 'config', '--file', file, 'remote.origin.pushurl', 'https://example.com/kept.git');
        const before = readFileSync(file, 'utf8');
        const kept = await wm.prepare(input);
        expect(kept.warnings).toEqual([expect.stringMatching(/^api: its \.git\/config is not a plain file/)]);
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(pushUrl(ws())).toBe('http://master.example.com/git-proxy/ws.git');
      },
    );

    it('resumes with a note when a killed git left locks behind, and once more without one (VM-3201)', async () => {
      const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
      for (const lock of ['config.lock', 'index.lock', 'HEAD.lock']) writeFileSync(ws('api', '.git', lock), '');
      const future = new Date(Date.now() + 86_400_000);
      utimesSync(ws('api', '.git', 'config.lock'), future, future);
      const moved = { ...input, readProxy: 'http://moved.example.com/git-proxy' };
      const kept = await wm.prepare(moved);
      expect(kept.repos.map((r) => r.name)).toEqual(['ws', 'api']);
      expect(kept.warnings).toEqual(['api: removed a .git/config.lock that a killed git left behind']);
      expect(pushUrl(ws('api'))).toBe('http://moved.example.com/git-proxy/api.git');
      expect((await wm.prepare(moved)).warnings).toEqual([]);
    });

    it('resumes with a note when the config lock is no plain file, and leaves it alone (VM-3201)', async () => {
      const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
      const other = join(tmp, 'other');
      writeFileSync(other, 'kept');
      symlinkSync(other, ws('api', '.git', 'config.lock'));
      const kept = await wm.prepare(input);
      expect(kept.warnings).toEqual([expect.stringMatching(/^api: its \.git\/config\.lock is not a plain file/)]);
      expect(readFileSync(other, 'utf8')).toBe('kept');
      expect(pushUrl(ws())).toBe('http://master.example.com/git-proxy/ws.git');
    });

    it('waits for a git that holds the config lock right now, and says nothing (VM-3201)', async () => {
      const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
      const lock = ws('api', '.git', 'config.lock');
      writeFileSync(lock, '');
      const release = setTimeout(() => rmSync(lock), 150);
      const kept = await wm.prepare(input);
      clearTimeout(release);
      expect(kept.warnings).toEqual([]);
      expect(pushUrl(ws('api'))).toBe('http://master.example.com/git-proxy/api.git');
    });

    it('writes the repo it was given, not one its git folder names as its common one', async () => {
      const input = await start([repo('ws', 'workspace'), repo('api', 'code')]);
      const other = join(tmp, 'other');
      git(tmp, 'init', '-q', other);
      const before = readFileSync(join(other, '.git', 'config'), 'utf8');
      writeFileSync(ws('api', '.git', 'commondir'), `${join(other, '.git')}\n`);
      await wm.prepare(input);
      expect(readFileSync(join(other, '.git', 'config'), 'utf8')).toBe(before);
    });
  });
}

it('a session of a project that had no repos resumes after its first repo was added', async () => {
  await wm.prepare({ ...base, repos: [] });
  const repos = [repo('ws', 'workspace')];
  for (let turn = 1; turn <= 2; turn++) {
    const kept = await wm.prepare({ ...base, repos });
    expect(kept).toMatchObject({
      dir: ws(),
      repos: [],
      warnings: [expect.stringContaining('ws: added to the project')],
    });
  }
  expect(git(ws(), 'remote')).toBe('');
});
