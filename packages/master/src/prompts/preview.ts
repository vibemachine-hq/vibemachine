/**
 * The effective harness of a run mode for a project (or globally): prompt builder options of the effective config,
 * additional instructions per layer, and the mode prompt from the store when the owner edited it (task 142). Used
 * by the run dispatcher (task 46) and `GET …/prompts/preview`.
 */
import {
  effectivePermissions,
  permissionRoleOf,
  resolveConfig,
  runsMayDeploy,
  withFullAccess,
  type ConfigOverrides,
  type Project,
  type PromptPreview,
} from '@vibem/shared';
import { layersOf } from '../auth/permissions.js';
import type { Repositories } from '../db/index.js';
import { permissionsSummary } from '../runs/permissions-summary.js';
import { renderHarness, type BuilderMode } from './builder.js';
import { estimateTokens, HARNESS_PREVIOUS, harnessHash } from './harness.js';

type Repos = Pick<Repositories, 'config'> & Partial<Pick<Repositories, 'prompts' | 'environments'>>;

export function effectiveHarness(
  repos: Repos,
  project: Project | null,
  mode: BuilderMode,
  /** Draft `prompt_builder` of the edited layer (project, else global) replacing its saved one (task 143). */
  draft?: { prompt_builder: Record<string, unknown> | null },
  /** A test run's role among parallel test sessions and the pass's gate session (task VM-657). */
  test?: { role: 'gate' | 'tasks' | null; gateRunId?: string | null },
): PromptPreview {
  const withDraft = (layer: ConfigOverrides): ConfigOverrides => {
    if (!draft) return layer;
    const next = { ...(layer as Record<string, unknown>) };
    if (draft.prompt_builder === null) delete next['prompt_builder'];
    else next['prompt_builder'] = draft.prompt_builder;
    return next as ConfigOverrides;
  };
  const global = (repos.config.get()?.data ?? {}) as ConfigOverrides;
  const resolved = resolveConfig({
    global: project ? global : withDraft(global),
    ...(project ? { project: withDraft(project.config_overrides as ConfigOverrides) } : {}),
  });
  const explainOf = new Map(resolved.explain.map((e) => [e.path, e]));
  // Additional instructions per layer: the project's value overrides the global one in the merged config, so both
  // are read from the provenance.
  const extraEntry = explainOf.get('prompt_builder.extra');
  const layerValue = (layer: 'global' | 'project') => {
    if (!extraEntry) return null;
    if (extraEntry.source === layer) return extraEntry.value as string | null;
    return (extraEntry.overridden.find((o) => o.source === layer)?.value as string | null | undefined) ?? null;
  };
  // The stored mode prompt (project, else global) replaces the built-in blocks only when someone edited it.
  const stored =
    (project ? repos.prompts?.list(project.id).find((p) => p.name === mode) : undefined) ??
    repos.prompts?.list(null).find((p) => p.name === mode);
  const edited = stored && !HARNESS_PREVIOUS[mode].includes(harnessHash(stored.body)) ? stored : undefined;
  // Environments the project's runs may deploy (VM-260).
  const deployEnvironments = project
    ? (repos.environments?.list(project.id) ?? [])
        .filter(runsMayDeploy)
        .map((e) => ({ name: e.name, url: e.url, gated: e.gate === 'approval' }))
    : [];
  const { text, blocks } = renderHarness(mode, {
    options: withFullAccess(resolved.config).prompt_builder,
    fullAccess: resolved.config.full_access,
    concurrentTest: resolved.config.parallel.concurrent_test,
    parallelTests: resolved.config.parallel.max_test_sessions > 1,
    ...(test?.role ? { testRole: test.role, gateRunId: test.gateRunId ?? null } : {}),
    reviewGate: resolved.config.alternation.review_gate,
    ...(deployEnvironments.length ? { deployEnvironments } : {}),
    extra: { global: layerValue('global'), project: layerValue('project') },
    custom: edited?.body ?? null,
    ...(mode === 'research' || mode === 'design'
      ? { writePaths: resolved.config.modes[mode].write_paths, maxTasks: resolved.config.modes[mode].max_tasks }
      : {}),
  });
  const ctx = resolved.config.context;
  const provider = (
    name: 'dynamic' | 'repo_map' | 'code_search',
    key: 'dynamic_budget_tokens' | 'repo_map_tokens' | 'code_search_tokens',
  ) => {
    const path = `context.${key}`;
    const source = (explainOf.get(path)?.source ?? 'default') as 'default' | 'global' | 'project';
    return { name, budget_tokens: ctx[key], where: name === 'dynamic' ? 'master' : 'node', path, source } as const;
  };
  // The generated permissions section of the mode's role (VM-922): live permissions of the previewed layer.
  const role = permissionRoleOf({
    kind: 'run',
    mode,
    parallelTest: mode === 'test' && resolved.config.parallel.max_test_sessions > 1,
  });
  const permissions = role
    ? (() => {
        const layers = layersOf(global, project?.config_overrides);
        const text = permissionsSummary(role, effectivePermissions(layers, role));
        return { role, text, tokens: estimateTokens(text) };
      })()
    : undefined;
  return {
    mode,
    project_id: project?.id ?? null,
    ...(permissions ? { permissions } : {}),
    context: [
      provider('dynamic', 'dynamic_budget_tokens'),
      provider('repo_map', 'repo_map_tokens'),
      provider('code_search', 'code_search_tokens'),
    ],
    text,
    tokens: estimateTokens(text),
    base: edited ? { scope: edited.scope, version: edited.version } : null,
    blocks: blocks.map((b) => ({
      id: b.id,
      tokens: estimateTokens(b.text),
      text: b.text,
      sources: b.options.map((path) => {
        // Both additional-instruction blocks read `prompt_builder.extra`: each comes from its own layer (task 314).
        if (b.id === 'extra.global' || b.id === 'extra.project') {
          return { path, source: b.id === 'extra.global' ? ('global' as const) : ('project' as const) };
        }
        const e = explainOf.get(path);
        return { path, source: e?.source ?? 'default' };
      }),
    })),
  };
}
