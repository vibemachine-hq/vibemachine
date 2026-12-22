# gitx: git provider adapters, registry adapters, integration migrations (VM-2222)

Paths are under `packages/master/src/`. Findings are in `candidates/gitx-*.json`, each with a failing test and a passing
control. "Read" means reading only.

## Read, no defect found

- The area list, whole files: `git/bitbucket-adapter.ts`, `git/factory.ts`, `git/gitea-adapter.ts`,
  `git/github-adapter.ts`, `git/github-permissions.ts`, `git/gitlab-adapter.ts`, `git/provider-ref.ts`,
  `git/ssh-git.ts`, `inbox/notice.ts`, `push/webpush.ts`, `integrations/ai-run-modes-migration.ts`,
  `integrations/mcp-modes-migration.ts`, `integrations/registry-migration.ts`,
  `integrations/removed-providers-migration.ts`, `registry/dockerhub-adapter.ts`, `registry/ghcr-adapter.ts`,
  `registry/tags.ts`.
- Callers and neighbours, whole: `git/gitea.ts`, `integrations/git-poll.ts`, `registry/{catalog,cleanup,facet}.ts`,
  `registry/builtin/store.ts`.

## Not reached

(in work)
