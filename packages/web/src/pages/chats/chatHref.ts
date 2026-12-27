/** A chat's address and the query of the live chats, apart from the page (VM-3085). */
import { type Project, type RunListQuery } from '@vibem/shared';

/**
 * A chat's page (VM-1440, design VM-1426): a workshop's Chat tab (`chats/<id>`); a product project lists its chats in
 * the Controller tab beside the controller (VM-1444: `controller?chat=<id>`, no id = the controller itself).
 */
export function chatHref(project: Pick<Project, 'slug' | 'kind'>, id?: string): string {
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  if (project.kind === 'workshop') return `${base}/chats${id ? `/${id}` : ''}`;
  return id ? `${base}/controller?chat=${encodeURIComponent(id)}` : `${base}/controller`;
}

/** `GET /runs` query of this project's running runs. */
export const liveRunsQuery = (projectId: string): RunListQuery => ({ project: projectId, status: 'running', limit: 5 });
