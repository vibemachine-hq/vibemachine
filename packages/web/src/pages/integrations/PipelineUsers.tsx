/**
 * The pipelines that name an integration, in its Remove dialog (VM-2562): the master removes it all the same and their
 * runs fail, so Remove waits for the tick, as deleting a used secret does (VM-2190).
 */
import type { Integration } from '@vibem/shared';

/** The labels of the pipelines that use it: `pipeline deploy (shop)`. */
export const pipelineLabels = (i: Pick<Integration, 'used_by'> | null | undefined): string[] =>
  (i?.used_by ?? []).map((u) => u.label);

export function PipelineUsers({
  users,
  confirmed,
  onConfirm,
}: {
  users: readonly string[];
  confirmed: boolean;
  onConfirm: (on: boolean) => void;
}) {
  if (users.length === 0) return null;
  return (
    <div className="flex flex-col gap-3 [overflow-wrap:anywhere]">
      <div>
        <p>{users.length === 1 ? 'This pipeline uses it:' : `These ${users.length} pipelines use it:`}</p>
        <ul className="mt-1 max-h-48 list-disc overflow-y-auto ps-5" aria-label="Used by">
          {users.map((u) => (
            <li key={u}>{u}</li>
          ))}
        </ul>
      </div>
      <label className="flex items-start gap-2 max-md:min-h-11">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-[var(--ac)]"
          checked={confirmed}
          onChange={(e) => onConfirm(e.target.checked)}
        />
        <span>Remove it anyway: the steps that use it fail until they name another integration</span>
      </label>
    </div>
  );
}
