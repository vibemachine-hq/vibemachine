# Extending VibeMachine

VibeMachine's pluggable parts are TypeScript interfaces in `packages/shared/src/extensions/` (SPEC §17.4). Core code
(services, routes, the loop) depends only on these interfaces and asks the **extension registry** for an
implementation by name or capability; concrete implementations are registered at startup.

| Kind (`registry` key) | Interface | Built-ins | Fake for tests |
|---|---|---|---|
| `provider` | `ProviderAdapter` — run spec → CLI command; output line → normalised `AgentEvent`s | `claude`, `codex` (M2, node) | `FakeProviderAdapter` |
| `runtime` | `Runtime` — start/stop/list a run's process | `docker`, `host` (node: `docker/runtime.ts`, `host/runtime.ts`) | `FakeRuntime` |
| `git` | `GitProvider` — repos, seeding, repo-scoped credentials | `none`, `builtin` (the master's built-in server), `gitea` (when `VIBEM_GITEA_URL` is set); hosts added at runtime are built through the git facet of their integration adapter (`gitea`, `forgejo`, `github`, `gitlab`) | `FakeGitProvider` (master `git/fake.ts`) |
| `notification` | `NotificationChannel` — deliver a message | the notify facets of the `webpush`, `ntfy`, `telegram`, `discord`, `slack`, `matrix`, `smtp` and `webhook` adapters (master `integrations/notify-*.ts`) | `FakeNotificationChannel` |
| `trigger` | `TriggerSource` — fires automations | `cron`, `webhook` (later) | `FakeTriggerSource` |
| `artifacts` | `ArtifactStore` — put/get/delete run outputs | `local` (master `artifacts/local-store.ts`) | `MemoryArtifactStore` |
| `context` | `ContextProvider` — prompt snippets within a token budget | `repo_map`, `code_search` (node `context.ts`) | `FakeContextProvider` |
| `integration` | `IntegrationStrategy` — branch → `merge_to` (merge or PR) | `direct`, `pull_request` (repo field `integration`, task VM-21: the merge service and `ProviderSync` over the provider's optional `openPullRequest`/`getPullRequest`/`listComments`/`listIssues`/`commentIssue`) | `FakeIntegrationStrategy`; `FakeGitProvider` pulls/issues |
| `adapter` | `IntegrationAdapter` — one provider of the integration model (SPEC §17.44.3, task VM-817): `detect`/`test`/`health` with resolved credentials, settings schema, kind facets reusing `GitProvider`, `NotificationChannel`, `ProviderAdapter` | registered in `registerMasterBuiltins`: git (`gitea`, `forgejo`, `github`, `gitlab`, `bitbucket`, `vibemachine` with the built-in server), registries (`oci`, `harbor`, `ghcr`, `dockerhub`), notifications (`ntfy`, `telegram`, `discord`, `slack`, `matrix`, `smtp`, `webhook`, `webpush`), secrets (`vault`), trackers (`jira`, `plane`); a provider without one can be recorded but not tested | `FakeIntegrationAdapter` (scripted capabilities, missing scopes, health answers) |

Fakes (except the git one) are exported from `@vibem/shared/testing`; they never touch Docker, the network or
provider limits.

## Rules
- Every implementation has a registry `name` (`^[a-z][a-z0-9-]{0,31}$`, unique per kind) and `capabilities` — flags,
  numeric limits or lists. Core code that needs a feature checks the capability (`git.capabilities.repos`,
  `registry.find('artifacts', { maxBytes: 1e8 })`), never the implementation's name or class.
- Only the registration modules name concrete classes: `packages/master/src/extensions.ts` (and the implementation's
  own folder/factory). `packages/master/test/extensions.test.ts` fails when other master modules import or name a
  concrete implementation; add new implementations to its `CONCRETE` map.
- Built-ins are added with `registerBuiltin`, which skips names already taken, so a test or plugin that registered an
  implementation under a built-in's name replaces it.
- Selection by configuration: e.g. `VIBEM_GIT_PROVIDER=<name>` picks the git provider; an unregistered name fails at
  startup with the list of registered names.

## Adding an implementation
1. Implement the interface (with its capability flags) next to the other implementations of its kind.
2. Register it in the startup module (`registerMasterBuiltins` on the master; the node daemon for runtimes and
   provider adapters).
3. Test it against the interface's behaviour; core tests keep using the fake.
4. Integration adapters (kind `adapter`, SPEC §17.44.9, task VM-822) must pass the shared contract suite:
   `describeIntegrationAdapterContract(name, { setup })` from `packages/master/test/integration-contract.ts`, where
   `setup(scenario)` returns the adapter and a config for `ok`, `missing_scopes`, `unreachable` and `unauthorized`.
   Give the adapter an injectable `FetchLike` and run the suite on recorded fixtures (`test/http-fixtures.ts`:
   `recordingFetch` against a container from `scripts/it-services.mjs` with `VIBEM_FIXTURES_RECORD=1`, then
   `replayFetch` in the gate). `test/registry2.contract.test.ts` is the worked example. Adapters of kind `registry`
   also pass `describeRegistryFacetContract` from `packages/master/test/registry-contract.ts` (VM-834) with their
   `registry` facet.

## Using the registry in tests
```ts
import { ExtensionRegistry } from '@vibem/shared';
const registry = new ExtensionRegistry().register('git', new MyGit());
const app = await buildApp({ env: loadEnv({ VIBEM_GIT_PROVIDER: 'my-git' }), extensions: registry, ... });
```
`app.extensions` exposes the registry (`describe()` lists kinds, names, built-in flags and capabilities).
