/**
 * Project › Settings › Git (task VM-1337): the project's commit identity — `git.identity.name` and `.email`, the author
 * and committer of everything VibeMachine commits for the project — as `SettingField` rows with their source
 * (built-in default, platform or this project), Reset and the shared Save bar. The platform default is edited with
 * the other `git.*` keys on Integrations › Git.
 */
import type { ConfigRow } from '../../ui/config.js';
import { ConfigTable, type ConfigEditing } from '../../ui/ConfigEditor.js';
import { Card, CardHeader, Pill } from '../../ui/kit.js';

/** The keys of the card, in order. */
export const COMMIT_IDENTITY_KEYS = ['git.identity.name', 'git.identity.email'] as const;

/** Rows of the card from a config document's rows (missing ones are left out). */
export function identityRows(rows: readonly ConfigRow[]): ConfigRow[] {
  return COMMIT_IDENTITY_KEYS.map((p) => rows.find((r) => r.path === p)).filter((r): r is ConfigRow => !!r);
}

export function CommitIdentityCard({
  rows,
  editing,
  inheritHref,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  inheritHref?: ((path: string) => string) | undefined;
}) {
  return (
    <Card>
      <CardHeader title="Commit identity" right={<Pill tone="tx3">owner-only</Pill>} />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
        Author and committer of what VibeMachine commits for this project: run commits, workshop auto-commits, platform
        merges, config sync, memory export and folder import. A change applies from the next run or merge.
      </p>
      <ConfigTable
        rows={identityRows(rows)}
        allRows={rows}
        layer="project"
        pending={editing.pending}
        selected={editing.selected}
        onSelect={editing.select}
        explainInline
        onEdit={editing.edit}
        onUndo={editing.undo}
        errors={editing.fieldErrors}
        saving={editing.saving}
        inheritHref={inheritHref}
      />
    </Card>
  );
}
