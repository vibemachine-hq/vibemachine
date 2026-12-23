// VM-2222: a kept session (chat, controller, run kept on a limit) is resumed with the project's repos of today. A repo
// added since its first start is not in the session's state.json: where the run cloned its repos itself, prepare()
// skips the clone but sets the push URL in the directory that does not exist; where the node cloned them, the new
// clone is not recorded and the resume after that clones over it. Both throw, so the session cannot wake any more.
// Expected: workspace.ts: "A kept session (resume, a later turn) keeps its clone"; SPEC 10: a message wakes a session.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WorkspaceManager, type PrepareInput, type WorkspaceRepo } from '../../../../packages/node/src/workspace.js';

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
function repo(name: string, role: 'workspace' | 'code'): WorkspaceRepo {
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

it('control: a session whose run cloned the repos resumes with the same repos', async () => {
  const input = await clonedByRun([repo('ws', 'workspace')]);
  await expect(wm.prepare(input)).resolves.toMatchObject({ repos: [{ name: 'ws' }] });
});

it('a session whose run cloned the repos resumes after a repo was added to the project', async () => {
  const input = await clonedByRun([repo('ws', 'workspace')]);
  const error = await wm.prepare({ ...input, repos: [...input.repos, repo('api', 'code')] }).then(
    () => null,
    (err: Error) => err.message,
  );
  expect(error).toBeNull();
});

it('a session whose repos the node cloned resumes twice after a repo was added to the project', async () => {
  const first = [repo('ws', 'workspace')];
  await wm.prepare({ ...base, repos: first });
  const now = { ...base, repos: [...first, repo('api', 'code')] };
  const errors: (string | null)[] = [];
  for (let turn = 1; turn <= 2; turn++) {
    errors.push(
      await wm.prepare(now).then(
        () => null,
        (err: Error) => err.message,
      ),
    );
  }
  expect(errors).toEqual([null, null]);
});

it('a session resumes after the folder of one of its repos was changed in the project', async () => {
  const input = await clonedByRun([repo('ws', 'workspace'), repo('api', 'code')]);
  const moved = input.repos.map((r) => (r.name === 'api' ? { ...r, path: 'services/api' } : r));
  const error = await wm.prepare({ ...input, repos: moved }).then(
    () => null,
    (err: Error) => err.message,
  );
  expect(error).toBeNull();
});
