/**
 * The effective harness of a run mode for a project (or globally): prompt builder options of the effective config,
 * the rules of each layer (VM-1735), and the mode prompt from the store when the owner edited it (task 142). Used
 * by the run dispatcher (task 46) and `GET …/prompts/preview`.
 */
import {
  effectivePermissions,
  permissionRoleOf,
  resolveConfig,
  runTimings,
  withFullAccess,
  type ConfigOverrides,
  type Project,
  type PromptPreview,
  workCycle,
  configModeOf,
  RULES_PROMPT,
  rulesPromptName,
} from '@vibem/shared';
import { layersOf } from '../auth/permissions.js';
import type { Repositories } from '../db/index.js';
import { permissionsSummary } from '../runs/permissions-summary.js';
import { renderHarness, type BuilderMode } from './builder.js';
import { estimateTokens, HARNESS_PREVIOUS, harnessHash } from './harness.js';

type Repos = Pick<Repositories, 'config'> & Partial<Pick<Repositories, 'prompts'>>;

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
  // Rules per layer (VM-1735): the prompts `rules` and `rules.<mode>` of the global layer and of the project.
  const ruleMode = configModeOf(mode);
  const layerPrompts = (projectId: string | null) => {
    const list = repos.prompts?.list(projectId) ?? [];
    return {
      common: list.find((p) => p.name === RULES_PROMPT),
      mode: list.find((p) => p.name === rulesPromptName(ruleMode)),
    };
  };
  const globalRules = layerPrompts(null);
  const projectRules = project ? layerPrompts(project.id) : { common: undefined, mode: undefined };
  const ruleVersion = (name: string, scope: 'global' | 'project') => {
    const layer = scope === 'global' ? globalRules : projectRules;
    return (name === RULES_PROMPT ? layer.common : layer.mode)?.version ?? 1;
  };
  // The stored mode prompt (project, else global) replaces the built-in blocks only when someone edited it.
  const stored =
    (project ? repos.prompts?.list(project.id).find((p) => p.name === mode) : undefined) ??
    repos.prompts?.list(null).find((p) => p.name === mode);
  const edited = stored && !HARNESS_PREVIOUS[mode].includes(harnessHash(stored.body)) ? stored : undefined;
  const { text, blocks } = renderHarness(mode, {
    options: withFullAccess(resolved.config).prompt_builder,
    fullAccess: resolved.config.full_access,
    concurrentTest: workCycle(resolved.config).testsBeside,
    parallelTests: workCycle(resolved.config).testSessions > 1,
    preGate: resolved.config.merge.pre_gate.commands.length > 0,
    pathChecks: resolved.config.verification.paths,
    ...(test?.role ? { testRole: test.role, gateRunId: test.gateRunId ?? null } : {}),
    rules: {
      global: { common: globalRules.common?.body ?? null, mode: globalRules.mode?.body ?? null },
      project: { common: projectRules.common?.body ?? null, mode: projectRules.mode?.body ?? null },
    },
    custom: edited?.body ?? null,
    ...(mode === 'research' || mode === 'design'
      ? {
          writePaths: resolved.config.task_types[mode].write_paths,
          maxTasks: resolved.config.task_types[mode].max_tasks,
        }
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
    parallelTest: mode === 'test' && workCycle(resolved.config).testSessions > 1,
  });
  const permissions = role
    ? (() => {
        const layers = layersOf(global, project?.config_overrides);
        const text = permissionsSummary(role, effectivePermissions(layers, role));
        return { role, text, tokens: estimateTokens(text) };
      })()
    : undefined;
  // Derived from the run length (VM-1601): when a run stops taking tasks and when it is warned.
  const maxRun = resolved.config.modes[configModeOf(mode)].max_run_minutes;
  return {
    mode,
    project_id: project?.id ?? null,
    ...(permissions ? { permissions } : {}),
    timings: { max_run_minutes: maxRun, ...runTimings(maxRun) },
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
      sources: b.rule
        ? // A rules block (VM-1735) comes from its layer's rules prompt.
          [{ path: `prompts/${b.rule.name}`, source: b.rule.scope }]
        : b.options.map((path) => ({ path, source: explainOf.get(path)?.source ?? 'default' })),
      ...(b.rule ? { rule: { ...b.rule, version: ruleVersion(b.rule.name, b.rule.scope) } } : {}),
    })),
  };
}
