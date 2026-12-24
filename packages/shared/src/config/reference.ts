/**
 * The configuration reference (task VM-11): `docs/CONFIG.md`, generated from the setting metadata and defaults
 * ({@link settingsIndex}) so it never drifts from the schema. Not committed (VM-1742): `pnpm docs:config` writes it
 * and the release workflows attach it to every release (`scripts/release.mjs` assets).
 */
import { SETTING_GROUPS, settingScope, settingsIndex, type SettingIndexEntry } from './meta.js';

const EFFECT: Record<SettingIndexEntry['meta']['effect'], string> = {
  immediate: 'at once',
  next_run: 'next run',
  restart: 'restart',
};

/** A table cell: one line, pipes escaped. */
function cell(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
}

/** The default as a short code value; long texts and big objects are described instead of printed. */
function defaultText(v: unknown, nullLabel?: string): string {
  if (v === undefined) return '—';
  if (v === null) return nullLabel ? `none (${nullLabel})` : '`null`';
  if (typeof v === 'string') {
    if (v === '') return '`""`';
    return v.length > 60 ? `text (${v.length} characters; see Settings)` : `\`${v.replace(/`/g, "'")}\``;
  }
  const json = JSON.stringify(v);
  if (json.length > 60) {
    if (Array.isArray(v)) return `${v.length} entries`;
    return `${Object.keys(v as object).length} entries`;
  }
  return `\`${json}\``;
}

/** Markdown of the whole reference, grouped like the settings pages. */
export function configReference(): string {
  const index = settingsIndex();
  const out: string[] = [
    '# Configuration reference',
    '',
    '<!-- Generated from packages/shared/src/config/meta.ts and schema.ts (task VM-11) by `pnpm docs:config`: do not',
    '     edit by hand and never commit it (VM-1742); every release carries it as an asset. -->',
    '',
    'Every setting of VibeMachine, grouped as on the Settings pages. Settings are layered: built-in defaults, then the',
    'global configuration, then a project’s own (SPEC §5). Change them in the web UI (Settings, or a project’s',
    'Settings tab), with `vibem config get <key>` and `vibem config set <key> <value>` (`--project <slug>` for a',
    'project), or through `PATCH /api/v1/config` and `PATCH /api/v1/projects/:slug/config` (docs/API.md). `*` in a',
    'key stands for any name (a mode such as `dev`, a provider, a channel). **Basic** marks the settings on the',
    'Basic page; **careful** and **dangerous** settings have side effects or weaken isolation. “Applies” says when a',
    'change takes effect. **Whole master** marks the settings a project cannot override: its settings refuse them.',
    '',
    'Environment variables of the master and node processes (ports, data directories, memory limits) are listed in',
    '[`INSTALL.md`](INSTALL.md#environment-variables).',
    '',
  ];
  for (const g of SETTING_GROUPS) {
    const rows = index.filter((e) => e.meta.group === g.id);
    if (rows.length === 0) continue;
    out.push(`## ${g.title}`, '', g.description, '', '| Key | Setting | Default | Applies | Description |');
    out.push('| --- | --- | --- | --- | --- |');
    for (const { path, meta, default: def } of rows) {
      const marks = [
        meta.basic ? '**Basic**' : '',
        meta.risk !== 'normal' ? `**${meta.risk}**` : '',
        settingScope(path) === 'master' ? '**Whole master**' : '',
      ]
        .filter(Boolean)
        .join(', ');
      const unit = meta.unit ? ` (${meta.unit})` : '';
      const desc = `${marks ? `${marks}. ` : ''}${meta.description}`;
      out.push(
        `| \`${path}\` | ${cell(meta.label + unit)} | ${cell(defaultText(def, meta.nullLabel))} | ` +
          `${EFFECT[meta.effect]} | ${cell(desc)} |`,
      );
    }
    out.push('');
  }
  return out.join('\n');
}
