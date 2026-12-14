/**
 * The Rules page (VM-1735, SPEC §6.3.2): the additional instructions of the prompt builder (`prompt_builder.extra` and
 * `prompt_builder.<mode>.extra`) leave the config. This data migration moves every stored layer's texts (the global
 * config and each project's overrides) into that layer's versioned prompts `rules` / `rules.<mode>` and removes the
 * keys from the layer, then tells the owner in one notice where each text went. Runs get the same text: the harness
 * renders the rules with the headings the additional instructions had. Idempotent: a layer without the keys is left
 * alone, and a rules prompt that already holds the text gets no new version.
 */
import { NOTICE_TTL_DAYS, RULE_MODES, rulesPromptName, type JsonObject, type RuleMode } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { NOTICE_OK } from '../inbox/notice.js';
import { unifiedDiff } from './diff.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const RULES_MIGRATION_ID = 'VM-1735-rules';

const AUTHOR = 'system:config-migration';
const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One text taken out of a layer: the rules prompt it belongs in and the config key it came from. */
export interface RuleExtra {
  /** `rules` or `rules.<mode>`. */
  name: string;
  /** `prompt_builder.extra` or `prompt_builder.<mode>.extra`. */
  key: string;
  body: string;
}

/**
 * A config layer without its `prompt_builder.extra` / `prompt_builder.<mode>.extra` keys and the non-empty texts they
 * held. `layer` is null when the layer has none of the keys (an empty or null value counts: it goes, no rule).
 * Objects the removal empties go too. The input is not modified.
 */
export function splitRuleExtras(layer: unknown): { layer: JsonObject | null; rules: RuleExtra[] } {
  if (!isObj(layer) || !isObj(layer.prompt_builder)) return { layer: null, rules: [] };
  const pb: JsonObject = { ...layer.prompt_builder };
  const rules: RuleExtra[] = [];
  let changed = false;
  const take = (value: unknown, mode: RuleMode | null) => {
    changed = true;
    if (typeof value === 'string' && value.trim()) {
      rules.push({
        name: rulesPromptName(mode),
        key: mode ? `prompt_builder.${mode}.extra` : 'prompt_builder.extra',
        body: value.trim(),
      });
    }
  };
  if ('extra' in pb) {
    take(pb.extra, null);
    delete pb.extra;
  }
  for (const mode of RULE_MODES) {
    const own = pb[mode];
    if (!isObj(own) || !('extra' in own)) continue;
    take(own.extra, mode);
    const { extra: _gone, ...rest } = own;
    if (Object.keys(rest).length) pb[mode] = rest;
    else delete pb[mode];
  }
  if (!changed) return { layer: null, rules: [] };
  const out: JsonObject = { ...layer };
  if (Object.keys(pb).length) out.prompt_builder = pb;
  else delete out.prompt_builder;
  return { layer: out, rules };
}

/** Whether a stored layer still has additional instructions to move. */
export function rulesMigrationNeeded(db: MasterDatabase): boolean {
  const { repos } = db;
  return (
    splitRuleExtras(repos.config.get()?.data).layer !== null ||
    repos.projects.list().some((p) => splitRuleExtras(p.config_overrides).layer !== null)
  );
}

/**
 * Writes the texts as a layer's rules prompts (a new version only when the body differs). Returns the names written.
 */
export function putRules(
  db: Pick<MasterDatabase, 'repos'>,
  projectId: string | null,
  rules: readonly RuleExtra[],
  author: string,
): string[] {
  const written: string[] = [];
  for (const r of rules) {
    const current = db.repos.prompts.getByName(projectId, r.name);
    if (current?.body === r.body) continue;
    db.repos.prompts.put({
      project_id: projectId,
      name: r.name,
      body: r.body,
      author,
      ...(current ? { diff: unifiedDiff(current.body, r.body, r.name) } : { agent_editable: false }),
    });
    written.push(r.name);
  }
  return written;
}

export interface RulesMigrationReport {
  /** `global` or `project <name>`: the moved keys → rules prompts. */
  moved: { layer: string; rules: { key: string; name: string }[] }[];
  notice_id: string | null;
}

/** Moves every stored layer's additional instructions into its rules prompts; one notice. Synchronous. */
export function migrateRules(db: MasterDatabase, now: () => number = Date.now): RulesMigrationReport {
  const { repos } = db;
  const report: RulesMigrationReport = { moved: [], notice_id: null };
  const global = splitRuleExtras(repos.config.get()?.data);
  if (global.layer) {
    putRules(db, null, global.rules, AUTHOR);
    repos.config.put(global.layer);
    if (global.rules.length) report.moved.push({ layer: 'global', rules: global.rules });
  }
  for (const p of repos.projects.list()) {
    const split = splitRuleExtras(p.config_overrides);
    if (!split.layer) continue;
    putRules(db, p.id, split.rules, AUTHOR);
    repos.projects.update(p.id, { config_overrides: split.layer });
    if (split.rules.length) report.moved.push({ layer: `project ${p.name}`, rules: split.rules });
  }
  if (report.moved.length === 0) return report;
  const item = repos.inbox.create({
    project_id: null,
    type: 'notice',
    urgency: 'low',
    blocking: false,
    title: `Run instructions moved to the Rules page (${report.moved.length} layer${report.moved.length === 1 ? '' : 's'})`,
    context: [
      'The additional instructions of the prompt builder left the config (VM-1735). Each text is now a versioned ' +
        'rule of its layer (Settings › Rules for the global ones, the project settings › Rules for a project; ' +
        '`vibem rules`). Runs get the same text as before.',
      '',
      ...report.moved.map((m) => `- ${m.layer}: ${m.rules.map((r) => `\`${r.key}\` → \`${r.name}\``).join(', ')}`),
    ].join('\n'),
    options: [{ key: NOTICE_OK, label: 'OK' }],
    default_option: NOTICE_OK,
    auto_resolve_at: new Date(now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
    created_by: AUTHOR,
  });
  report.notice_id = item.id;
  return report;
}
