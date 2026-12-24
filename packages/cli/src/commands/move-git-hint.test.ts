// VM-2966: the command `project move-git` prints for a repo without access works as pasted, without VIBEM_PROJECT.
import type { FetchLike } from '@vibem/shared';
import { expect, it } from 'vitest';
import { main } from '../index.js';
import { fakeIO } from '../../test/io.js';

it('the printed repo set command names the project', async () => {
  const calls: string[] = [];
  const fetch = ((url: string, init?: { method?: string }) => {
    const call = `${init?.method ?? 'GET'} ${new URL(url).pathname.replace('/api/v1', '')}`;
    calls.push(call);
    const repo = { name: 'web', remote: 'https://git.example.com/acme/web.git' };
    const body = call.endsWith('/git-provider')
      ? {
          dry_run: true,
          from: 'old',
          to: 'new',
          repos: [
            { ...repo, hosted: true, provider_access_before: false, provider_access: false, remote_trusted: false },
          ],
          blocking: [],
          links_removed: 0,
          project: { slug: 'shop' },
        }
      : repo;
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: '',
      headers: new Headers(),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  }) as unknown as FetchLike;
  const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake' }; // secret-scan: allow (fake)
  const io = fakeIO({ env, fetch });
  expect(await main(['project', 'move-git', 'shop', '--to', 'new', '--dry-run'], io), io.stderr.join('\n')).toBe(0);
  const printed = /\(vibem (repo set [^)]+)\)/.exec(io.stdout.join('\n'))?.[1];
  expect(printed).toBe('repo set web --project shop --remote https://git.example.com/acme/web.git');

  const pasted = fakeIO({ env, fetch });
  await main(printed!.split(' '), pasted);
  expect(pasted.stderr.join('\n')).not.toContain('no project');
  expect(calls.at(-1)).toBe('PATCH /projects/shop/repos/web');
});
