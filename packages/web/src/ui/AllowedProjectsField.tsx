/**
 * The "Projects" choice of an integration (SPEC §17.44.1 `allowed_projects`): all projects (empty list) or some. Shared
 * by the integration dialog and the Git providers dialog, whose rows are mirrored integrations (VM-1358).
 */
import type { Project } from '@vibem/shared';

export function AllowedProjectsField({
  projects,
  allowed,
  onChange,
}: {
  projects: readonly Pick<Project, 'id' | 'name'>[];
  /** Project ids; empty = all projects. */
  allowed: readonly string[];
  onChange: (next: string[]) => void;
}) {
  return (
    // min-w-0: a fieldset is min-content wide by default, so long names would not truncate (VM-1088).
    <fieldset className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
      <legend className="mb-1">Projects</legend>
      <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
        <input type="checkbox" checked={allowed.length === 0} onChange={() => onChange([])} />
        All projects
      </label>
      {projects.length > 0 ? (
        <div className="flex max-h-40 min-w-0 flex-col gap-1 overflow-y-auto">
          {projects.map((p) => (
            <label key={p.id} className="flex min-w-0 items-center gap-2 text-[13px] text-tx max-md:min-h-11">
              <input
                type="checkbox"
                checked={allowed.includes(p.id)}
                onChange={(e) => onChange(e.target.checked ? [...allowed, p.id] : allowed.filter((x) => x !== p.id))}
              />
              <span className="min-w-0 truncate" title={p.name}>
                {p.name}
              </span>
            </label>
          ))}
        </div>
      ) : null}
    </fieldset>
  );
}
