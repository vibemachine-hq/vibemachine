/** Query key of a project's repos, apart from the page (VM-3085). */

export const reposKey = (projectId: string) => ['repos', 'list', projectId] as const;
