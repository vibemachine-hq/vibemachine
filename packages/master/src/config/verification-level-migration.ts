/**
 * Verification level (task VM-1756): once, every stored layer (global and each project's) that sets the verification
 * keys a level's preset covers but no `verification.level` moves to its nearest level (`verificationLevelOfLayer`,
 * `@vibem/shared`): keys equal to the preset go into the level, the others stay as exceptions, and the owner gets one
 * notice naming each change. A data migration rather than a read-time mapping, because the keys stay valid: an
 * exception the owner sets later must stay an exception. Idempotent: a layer with a level is left alone.
 */
import {
  getConfigPath,
  NOTICE_TTL_DAYS,
  resolveConfig,
  VERIFICATION_PRESETS,
  verificationLevelOfLayer,
  type ConfigOverrides,
  type JsonObject,
} from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { NOTICE_OK } from '../inbox/notice.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const VERIFICATION_LEVEL_MIGRATION_ID = 'VM-1756-verification-level';

const AUTHOR = 'system:config-migration';

/** Whether a stored layer has verification keys to move into a level. */
export function verificationLevelNeeded(db: MasterDatabase): boolean {
  const { repos } = db;
  return (
    verificationLevelOfLayer(repos.config.get()?.data).changes.length > 0 ||
    repos.projects.list().some((p) => verificationLevelOfLayer(p.config_overrides).changes.length > 0)
  );
}

export interface VerificationLevelReport {
  /** `global` or `project <name>`, the level it got and the notes of its changes. */
  moved: { layer: string; level: string; notes: string[] }[];
  notice_id: string | null;
}

/** Moves each layer to its level; one notice. Synchronous, the data migration wraps it in a transaction. */
export function migrateVerificationLevel(db: MasterDatabase, now: () => number = Date.now): VerificationLevelReport {
  const { repos } = db;
  const report: VerificationLevelReport = { moved: [], notice_id: null };
  const levelOf = (doc: unknown) => (doc as { verification?: { level?: string } }).verification?.level ?? '';
  const global = verificationLevelOfLayer(repos.config.get()?.data);
  if (global.changes.length) {
    report.moved.push({ layer: 'global', level: levelOf(global.doc), notes: global.changes.map((c) => c.note) });
  }
  const oldGlobal = repos.config.get()?.data as ConfigOverrides | undefined;
  const newGlobal = (global.changes.length ? global.doc : oldGlobal) as ConfigOverrides | undefined;
  for (const p of repos.projects.list()) {
    const r = verificationLevelOfLayer(p.config_overrides);
    let doc = r.doc as JsonObject;
    const notes = r.changes.map((c) => c.note);
    // Across layers (a global and a project level, or a global level over a project's keys) a project keeps what
    // it had: each preset key whose effective value would change is set in the project as an exception.
    const effective = (g: ConfigOverrides | undefined, project: unknown) =>
      resolveConfig({ global: g, project: project as ConfigOverrides }).config;
    const before = effective(oldGlobal, p.config_overrides);
    const after = effective(newGlobal, doc);
    for (const key of Object.keys(VERIFICATION_PRESETS.standard)) {
      const was = getConfigPath(before, key);
      if (JSON.stringify(getConfigPath(after, key)) === JSON.stringify(was)) continue;
      doc = setPath(doc, key.split('.'), was);
      notes.push(`\`${key}\` ${String(was)} (the value it had) set as an exception of this project`);
    }
    if (!notes.length) continue;
    repos.projects.update(p.id, { config_overrides: doc as ConfigOverrides }, 'verification level (VM-1756)');
    report.moved.push({ layer: `project ${p.name}`, level: levelOf(doc) || 'no level of its own', notes });
  }
  if (global.changes.length) repos.config.put(global.doc as ConfigOverrides, 'verification level (VM-1756)');
  if (report.moved.length === 0) return report;
  const item = repos.inbox.create({
    project_id: null,
    type: 'notice',
    urgency: 'low',
    blocking: false,
    title: `Verification settings became a verification level (${report.moved.length} layer${report.moved.length === 1 ? '' : 's'})`,
    context: [
      'How strictly work is checked is one setting now, the verification level (quick, standard or thorough; ' +
        'Settings › Work cycle, VM-1756). Each layer below got the level nearest to its verification settings; what ' +
        'the level does not cover stays as an exception. Runs check the same as before.',
      '',
      ...report.moved.flatMap((m) => [`- ${m.layer}: ${m.level}`, ...m.notes.map((n) => `  - ${n}`)]),
    ].join('\n'),
    options: [{ key: NOTICE_OK, label: 'OK' }],
    default_option: NOTICE_OK,
    auto_resolve_at: new Date(now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
    created_by: AUTHOR,
  });
  report.notice_id = item.id;
  return report;
}

/** A copy of `doc` with `value` at `path`. */
function setPath(doc: JsonObject, path: readonly string[], value: unknown): JsonObject {
  const [head, ...rest] = path;
  if (head === undefined) return doc;
  const child = doc[head];
  const obj = typeof child === 'object' && child !== null && !Array.isArray(child) ? (child as JsonObject) : {};
  return { ...doc, [head]: rest.length === 0 ? value : setPath(obj, rest, value) };
}
