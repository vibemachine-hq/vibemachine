/** Fills the query cache with the page's early answers before the first render (VM-3078, `early.ts`). */
import type { QueryClient } from '@tanstack/react-query';
import type { AuthMe, Project, TaskBoard } from '@vibem/shared';
import { ME_KEY } from '../auth/AuthGate.js';
import { boardKey, mergeBoard } from '../pages/board/boardData.js';
import { projectKey } from '../ui/projects.js';
import { takeArrived } from './early.js';

/** How long the first render waits for answers still on their way: usually they are there before the bundle has run. */
const WAIT_MS = 100;

export async function seedEarly(client: QueryClient, waitMs = WAIT_MS): Promise<void> {
  const early = globalThis.__vibemEarly;
  if (!early) return;
  await Promise.race([early.done, new Promise((r) => setTimeout(r, waitMs))]);
  for (const { url, at: updatedAt, data } of takeArrived()) {
    const { pathname, searchParams } = new URL(url, 'http://localhost');
    const slug = searchParams.get('filter[slug]');
    const board = /\/projects\/([^/]+)\/task-board$/.exec(pathname)?.[1];
    if (board) client.setQueryData(boardKey(board), mergeBoard(undefined, data as TaskBoard), { updatedAt });
    else if (slug)
      client.setQueryData(projectKey(slug), (data as { items: Project[] }).items[0] ?? null, { updatedAt });
    else if (pathname.endsWith('/auth/me')) client.setQueryData(ME_KEY, data as AuthMe, { updatedAt });
  }
}
