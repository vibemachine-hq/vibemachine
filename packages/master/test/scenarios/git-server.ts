// Git remotes for the scenario suite (task 218): bare repos served over smart HTTP by `git http-backend` (the master
// merges only repos with an http(s) remote, task 52), and a git provider whose `mergeBranch` really merges in the
// bare repo — fast-forward, else a merge commit, a conflict changes nothing (like Gitea's merge API).
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import type {
  DeleteMergedBranchInput,
  DeleteMergedBranchResult,
  MergeBranchInput,
  MergeBranchResult,
} from '@vibem/shared';
import { FakeGitProvider } from '../../src/git/fake.js';
import { listenOnTestPort } from '../ports.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * Serves `<root>/<name>.git` at `http://127.0.0.1:<port>/<name>.git` (read + push, no auth) on a free test port
 * (retried when another worker takes it first).
 */
export async function serveGit(root: string, host = '127.0.0.1'): Promise<{ url: string; close: () => Promise<void> }> {
  const backend = join(git(root, '--exec-path'), 'git-http-backend');
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const cgi = spawn(backend, [], {
      env: {
        ...GIT_ENV,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: 'scenario',
        REQUEST_METHOD: req.method ?? 'GET',
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: req.headers['content-encoding'] } : {}),
        ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
      },
    });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let headersDone = false;
    cgi.stdout.on('data', (chunk: Buffer) => {
      if (headersDone) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      headersDone = true;
      let status = 200;
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const name = line.slice(0, i).trim();
        const value = line.slice(i + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else res.setHeader(name, value);
      }
      res.writeHead(status);
      res.write(head.subarray(end + 4));
    });
    cgi.stdout.on('end', () => res.end());
    cgi.on('error', () => res.writeHead(500).end());
  });
  const port = await listenOnTestPort(
    (p) =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(p, host, () => {
          server.off('error', reject);
          resolve();
        });
      }),
  );
  return {
    url: `http://${host}:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** {@link FakeGitProvider} with real merges in the bare repos under `root` (`<repo>.git`). */
export class BareGitProvider extends FakeGitProvider {
  constructor(private readonly root: string) {
    super('scenario');
  }

  override async mergeBranch(input: MergeBranchInput): Promise<MergeBranchResult> {
    this.calls.push(`mergeBranch:${input.repo}:${input.head}->${input.base}`);
    const bare = join(this.root, `${input.repo}.git`);
    const work = mkdtempSync(join(this.root, '.merge-'));
    try {
      try {
        git(this.root, 'clone', '--quiet', bare, work);
        git(work, 'checkout', '--quiet', input.base);
        git(work, 'rev-parse', '--verify', `origin/${input.head}`);
      } catch (err) {
        return { status: 'missing', message: err instanceof Error ? err.message : String(err) };
      }
      const head = `origin/${input.head}`;
      if (git(work, 'rev-list', '--count', `${input.base}..${head}`) === '0') return { status: 'up_to_date' };
      let status: 'fast_forward' | 'merged' = 'merged';
      try {
        git(work, 'merge-base', '--is-ancestor', input.base, head);
        git(work, 'merge', '--quiet', '--ff-only', head);
        status = 'fast_forward';
      } catch {
        try {
          git(
            work,
            '-c',
            'user.name=gitea',
            '-c',
            'user.email=g@g',
            'merge',
            '--quiet',
            '--no-ff',
            '-m',
            input.title,
            head,
          );
        } catch {
          const files = git(work, 'diff', '--name-only', `${input.base}...${head}`).split('\n').filter(Boolean);
          return { status: 'conflict', files };
        }
      }
      git(work, 'push', '--quiet', 'origin', `HEAD:${input.base}`);
      if (input.deleteHead) git(work, 'push', '--quiet', 'origin', '--delete', input.head);
      this.merges.push({ ...input });
      return { status, sha: git(work, 'rev-parse', 'HEAD') };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** Deletes `branch` only when `base` already contains its head (task 300), like the Gitea provider. */
  override async deleteMergedBranch(input: DeleteMergedBranchInput): Promise<DeleteMergedBranchResult> {
    this.calls.push(`deleteMergedBranch:${input.repo}:${input.branch}->${input.base}`);
    const bare = join(this.root, `${input.repo}.git`);
    try {
      git(this.root, '--git-dir', bare, 'rev-parse', '--verify', `refs/heads/${input.branch}`);
    } catch {
      return 'missing';
    }
    try {
      git(this.root, '--git-dir', bare, 'merge-base', '--is-ancestor', input.branch, input.base);
    } catch {
      return 'not_merged';
    }
    git(this.root, '--git-dir', bare, 'branch', '-D', input.branch);
    this.deleted.push({ ...input });
    return 'deleted';
  }
}
