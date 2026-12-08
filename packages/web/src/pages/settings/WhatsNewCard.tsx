/**
 * Settings › Updates & backups › What's new (task VM-1024): every master update from `GET /system/updates`, newest
 * first — from which build to which, and the tasks that went in, grouped by milestone with notable fixes first, each a
 * link to its task. The newest update is open, older ones fold. The first recorded start is the baseline line.
 * With `whats_new.smoke_check` on (task VM-1132) each update shows its smoke check: a passed/failed pill in the head
 * and, in the body, the checks (the failed ones with why).
 */
import { useQuery } from '@tanstack/react-query';
import type {
  MasterBuildRef,
  MasterUpdate,
  MasterUpdateList,
  MasterUpdateSmoke,
  MasterUpdateTask,
} from '@vibem/shared';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill, type Tone } from '../../ui/kit.js';

export const MASTER_UPDATES_KEY = ['system', 'updates'] as const;

/** `0.4.0 (5ff28402)`. */
export function buildText(b: MasterBuildRef): string {
  return b.commit ? `${b.version} (${b.commit.slice(0, 8)})` : b.version;
}

/** The tasks by milestone, in the order they come (notable first); tasks without one last. */
export function byMilestone(tasks: readonly MasterUpdateTask[]): { label: string; tasks: MasterUpdateTask[] }[] {
  const groups = new Map<string, { label: string; tasks: MasterUpdateTask[] }>();
  for (const t of tasks) {
    const id = t.milestone?.id ?? '';
    const label = t.milestone ? `${t.milestone.key} · ${t.milestone.title}` : 'No milestone';
    const g = groups.get(id) ?? { label, tasks: [] };
    g.tasks.push(t);
    groups.set(id, g);
  }
  const none = groups.get('');
  groups.delete('');
  return [...groups.values(), ...(none ? [none] : [])];
}

/** `12 tasks · 3 fixes · 5 merges`. */
export function updateSummary(u: MasterUpdate): string {
  if (u.source === 'none') return 'no task list: its commit is no merge VibeMachine made';
  const fixes = u.tasks.filter((t) => t.type === 'bug').length;
  return [plural(u.tasks.length, 'task'), fixes ? plural(fixes, 'fix', 'fixes') : null, plural(u.merges, 'merge')]
    .filter(Boolean)
    .join(' · ');
}

const TYPE: Record<string, { label: string; tone: Tone }> = {
  bug: { label: 'fix', tone: 'red' },
  feature: { label: 'feature', tone: 'blue' },
};

function TaskRow({ task, slug }: { task: MasterUpdateTask; slug: string | null }) {
  const type = TYPE[task.type] ?? { label: task.type, tone: 'gray' as Tone };
  return (
    <li className="flex min-w-0 items-baseline gap-2 py-1 text-[13px]">
      {slug ? (
        <Link
          className="shrink-0 font-mono text-[12px] text-blue hover:underline"
          to={`/projects/${encodeURIComponent(slug)}/board?task=${encodeURIComponent(task.key)}`}
        >
          {task.key}
        </Link>
      ) : (
        <span className="shrink-0 font-mono text-[12px] text-tx2">{task.key}</span>
      )}
      <span className="shrink-0">
        <Pill tone={type.tone}>{type.label}</Pill>
      </span>
      <span className="min-w-0 [overflow-wrap:anywhere] text-tx">{task.title}</span>
    </li>
  );
}

/** `9 of 9 checks passed` / `2 of 9 checks failed`. */
export function smokeLabel(s: MasterUpdateSmoke): string {
  const failed = s.checks.filter((c) => !c.ok).length;
  return failed
    ? `${failed} of ${s.checks.length} checks failed`
    : `${s.checks.length} of ${s.checks.length} checks passed`;
}

function SmokePill({ smoke }: { smoke: MasterUpdateSmoke }) {
  return (
    <span data-testid="whats-new-smoke-pill" title={smokeLabel(smoke)}>
      <Pill tone={smoke.ok ? 'green' : 'red'}>{smoke.ok ? 'smoke passed' : 'smoke failed'}</Pill>
    </span>
  );
}

function SmokeSection({ smoke }: { smoke: MasterUpdateSmoke }) {
  const failed = smoke.checks.filter((c) => !c.ok);
  return (
    <section className="pt-1 pb-1" data-testid="whats-new-smoke">
      <h4 className="flex flex-wrap items-baseline gap-x-2 text-[12px] font-semibold text-tx2">
        <span className={smoke.ok ? 'text-green' : 'text-red'}>
          {smoke.ok ? 'Smoke check passed' : 'Smoke check failed'}
        </span>
        <span className="font-normal text-tx3">{smokeLabel(smoke)}</span>
        <span className="font-normal text-tx3" title={fullTime(smoke.at)}>
          {ago(smoke.at)}
        </span>
      </h4>
      {failed.length ? (
        <ul>
          {failed.map((c) => (
            <li key={`${c.name}:${c.path}`} className="flex min-w-0 items-baseline gap-2 py-0.5 text-[13px]">
              <span className="shrink-0 font-mono text-[12px] text-red">{c.name}</span>
              <span className="min-w-0 [overflow-wrap:anywhere] text-tx2">
                {c.error ?? 'failed'}
                {c.status !== null && !c.error?.startsWith('HTTP') ? ` · HTTP ${c.status}` : ''}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-[12px] text-tx3 [overflow-wrap:anywhere]">
        {`Checked: ${smoke.checks.map((c) => c.name).join(', ')}`}
        {smoke.web_build ? ` · web build ${smoke.web_build}` : ''}
      </p>
    </section>
  );
}

function UpdateBody({ u }: { u: MasterUpdate }) {
  const slug = u.project?.slug ?? null;
  return (
    <div className="px-4 pb-3">
      {u.smoke ? <SmokeSection smoke={u.smoke} /> : null}
      {u.source !== 'none' ? (
        <p className="pb-1 text-[12px] text-tx3 [overflow-wrap:anywhere]">
          {`${plural(u.merges, 'merge')} into ${u.project?.name ?? 'a deleted project'}${u.repo ? ` · ${u.repo}` : ''}` +
            (u.source === 'time' ? ' since the previous build (by time: its commit is no merge VibeMachine made)' : '')}
        </p>
      ) : null}
      {u.source !== 'none' && u.tasks.length === 0 ? (
        <p className="text-[13px] text-tx3">No tasks in these merges.</p>
      ) : null}
      {byMilestone(u.tasks).map((g) => (
        <section key={g.label} className="pt-2">
          <h4 className="text-[12px] font-semibold text-tx2 [overflow-wrap:anywhere]">{g.label}</h4>
          <ul>
            {g.tasks.map((t) => (
              <TaskRow key={t.id} task={t} slug={slug} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function UpdateHead({ u }: { u: MasterUpdate }) {
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="font-mono text-[13px] text-tx [overflow-wrap:anywhere]">
        {u.from ? `${buildText(u.from)} → ${buildText(u.to)}` : buildText(u.to)}
      </span>
      <span className="text-[12px] text-tx3">{u.from ? updateSummary(u) : 'first recorded start'}</span>
      {u.smoke ? <SmokePill smoke={u.smoke} /> : null}
      <span className="ml-auto text-[12px] text-tx3" title={fullTime(u.at)}>
        {ago(u.at)}
      </span>
    </span>
  );
}

export function WhatsNewCard() {
  const q = useQuery({
    queryKey: MASTER_UPDATES_KEY,
    queryFn: () => api.ops.getMasterUpdates({}) as Promise<MasterUpdateList>,
    staleTime: 60_000,
  });
  const items = q.data?.items ?? [];
  const updates = items.filter((u) => u.from);
  return (
    <Card>
      <CardHeader
        title="What's new"
        right={updates[0] ? <Pill tone="green">{`updated ${ago(updates[0].at)}`}</Pill> : null}
      />
      {q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : updates.length === 0 ? (
        <p className="max-w-[calc(72ch+2rem)] px-4 py-3 text-[13px] text-tx2">
          {items[0]
            ? `No update since this master first started on ${buildText(items[0].to)} ${ago(items[0].at)}. After an update, the tasks that went in show up here and in the inbox.`
            : 'After the next master update, the tasks that went in show up here and in the inbox.'}
        </p>
      ) : (
        <ul className="divide-y divide-bd" data-testid="whats-new">
          {items.map((u, i) => (
            <li key={u.id} data-testid="whats-new-update">
              {u.from ? (
                <details open={i === 0} className="group">
                  <summary className="flex min-w-0 cursor-pointer items-baseline gap-2 px-4 py-2.5">
                    <UpdateHead u={u} />
                  </summary>
                  <UpdateBody u={u} />
                </details>
              ) : (
                <div className="flex min-w-0 px-4 py-2.5">
                  <UpdateHead u={u} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
