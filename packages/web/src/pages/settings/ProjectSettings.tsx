/**
 * Project · Settings (task 70, DESIGN §5): `SettingsSubNav` (General, Modes & models, Limits & budget, Placement,
 * Gates, Other, MCP, Prompts, Secrets, Danger zone) beside the section. Config sections show the project's effective
 * config with provenance (`GET /projects/:id/config?effective=1&explain=1`), Override/Reset per key as pending edits,
 * the explain panel of the selected key, and a sticky Save that sends one merge patch with If-Match. The Danger zone
 * turns the project's danger switches on (owner password, auto-revert) / off and archives the project.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, Project } from '@vibem/shared';
import { useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import {
  buildPatch,
  PROJECT_CONFIG_SECTIONS,
  rowsOf,
  sectionRows,
  showValue,
  type PendingEdit,
} from '../../ui/config.js';
import { ConfigTable, ExplainPanel, SaveBar, SettingsSubNav } from '../../ui/ConfigEditor.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, EmptyState, Note, StatusPill } from '../../ui/kit.js';
import { Button, Dialog, Segmented } from '../controls.js';

export const projectConfigKey = (projectId: string) => ['config', 'project', projectId] as const;

const PLACEHOLDERS = [
  { key: 'mcp', label: 'MCP', task: 138, what: 'MCP servers per mode (switch matrix).' },
  { key: 'prompts', label: 'Prompts', task: 143, what: 'Prompt builder with versions, diff and revert.' },
  { key: 'secrets', label: 'Secrets', task: 326, what: 'Project-scoped vault secrets (names only).' },
] as const;

type SectionKey =
  'general' | (typeof PROJECT_CONFIG_SECTIONS)[number]['key'] | (typeof PLACEHOLDERS)[number]['key'] | 'danger';

const NAV: { key: SectionKey; label: string }[] = [
  { key: 'general', label: 'General' },
  ...PROJECT_CONFIG_SECTIONS.map((s) => ({ key: s.key, label: s.label })),
  ...PLACEHOLDERS.map((p) => ({ key: p.key, label: p.label })),
  { key: 'danger', label: 'Danger zone' },
];

export function useProjectConfig(projectId: string) {
  return useQuery({
    queryKey: projectConfigKey(projectId),
    queryFn: () =>
      api.ops.getProjectConfig({
        params: { id: projectId },
        query: { effective: true, explain: true } as never,
      }) as Promise<ConfigDocument>,
  });
}

function saveError(err: unknown): string {
  return err instanceof ApiError && err.code === 'version_conflict'
    ? 'The config changed meanwhile — reloaded; check your edits and save again.'
    : errorMessage(err);
}

export function ProjectSettings({ project }: { project: Project }) {
  const [params, setParams] = useSearchParams();
  const raw = params.get('section');
  const section: SectionKey = NAV.some((n) => n.key === raw) ? (raw as SectionKey) : 'general';
  const doc = useProjectConfig(project.id);
  const qc = useQueryClient();
  const [pending, setPending] = useState<Map<string, PendingEdit>>(new Map());
  const [selected, setSelected] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (v: { patch: Record<string, unknown>; version: number }) =>
      api.ops.patchProjectConfig(
        { params: { id: project.id }, body: v.patch as never },
        { ifVersion: v.version },
      ) as Promise<ConfigDocument>,
    onSuccess: () => setPending(new Map()),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['config'] }),
  });
  const go = (k: SectionKey) => {
    const next = new URLSearchParams(params);
    if (k === 'general') next.delete('section');
    else next.set('section', k);
    setParams(next, { replace: true });
  };
  const rows = rowsOf(doc.data);
  const counts = new Map<string, number>();
  for (const s of PROJECT_CONFIG_SECTIONS) {
    counts.set(s.key, sectionRows(rows, s, PROJECT_CONFIG_SECTIONS).filter((r) => r.source === 'project').length);
  }
  const cfgSection = PROJECT_CONFIG_SECTIONS.find((s) => s.key === section);
  const placeholder = PLACEHOLDERS.find((p) => p.key === section);

  return (
    <div className="flex min-w-0 gap-5 max-md:flex-col max-md:gap-3">
      <SettingsSubNav<SectionKey>
        value={section}
        onChange={go}
        items={NAV.map((n) => ({
          ...n,
          badge: counts.get(n.key) ? (
            <span className="font-mono text-[11px] text-blue" title="Project overrides">
              {counts.get(n.key)}
            </span>
          ) : undefined,
        }))}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {cfgSection ? (
          doc.error ? (
            <Note tone="red">{errorMessage(doc.error)}</Note>
          ) : !doc.data ? (
            <Note>Loading…</Note>
          ) : (
            <>
              <div className="grid grid-cols-[minmax(0,1fr)_280px] items-start gap-3 max-lg:grid-cols-1">
                <Card>
                  <CardHeader
                    title={cfgSection.label}
                    right={
                      <span className="text-[12px] text-tx3 max-md:hidden">Project overrides win over global</span>
                    }
                  />
                  <ConfigTable
                    rows={sectionRows(rows, cfgSection, PROJECT_CONFIG_SECTIONS)}
                    layer="project"
                    pending={pending}
                    selected={selected}
                    onSelect={setSelected}
                    onEdit={(path, edit) => {
                      save.reset();
                      setPending((p) => new Map(p).set(path, edit));
                    }}
                    onUndo={(path) =>
                      setPending((p) => {
                        const next = new Map(p);
                        next.delete(path);
                        return next;
                      })
                    }
                  />
                </Card>
                <Card className="sticky top-0 max-lg:static">
                  <CardHeader title="Explain" />
                  <ExplainPanel row={rows.find((r) => r.path === selected)} />
                </Card>
              </div>
            </>
          )
        ) : placeholder ? (
          <EmptyState title={placeholder.label}>
            {placeholder.what} <span className="text-tx3">{`(coming with task ${placeholder.task})`}</span>
          </EmptyState>
        ) : section === 'danger' ? (
          <DangerZone project={project} doc={doc.data} />
        ) : (
          <General project={project} doc={doc.data} />
        )}
        <SaveBar
          count={pending.size}
          saving={save.isPending}
          error={save.error ? saveError(save.error) : null}
          onDiscard={() => {
            save.reset();
            setPending(new Map());
          }}
          onSave={() => doc.data && save.mutate({ patch: buildPatch(pending), version: doc.data.version })}
        />
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-2 px-4 py-1.5 text-[13px] max-md:grid-cols-[110px_minmax(0,1fr)]">
      <dt className="text-tx3">{label}</dt>
      <dd className="min-w-0 break-words text-tx2">{children}</dd>
    </div>
  );
}

function General({ project, doc }: { project: Project; doc: ConfigDocument | undefined }) {
  const overrides = rowsOf(doc).filter((r) => r.source === 'project');
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader title="Project" />
        <dl className="py-2">
          <Fact label="Name">{project.name}</Fact>
          <Fact label="Slug · key prefix">
            <span className="font-mono text-[12px]">{`${project.slug} · ${project.key_prefix}`}</span>
          </Fact>
          <Fact label="Status">
            <StatusPill status={project.status} />
          </Fact>
          <Fact label="Created">{ago(project.created_at)}</Fact>
          {project.description ? <Fact label="Description">{project.description}</Fact> : null}
          {doc?.updated_at ? <Fact label="Config changed">{ago(doc.updated_at)}</Fact> : null}
        </dl>
      </Card>
      <Card>
        <CardHeader title="Project overrides" right={<span className="font-mono">{overrides.length}</span>} />
        {overrides.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">
            None — this project uses the global config. Override keys in the sections on the left.
          </p>
        ) : (
          <ul className="flex flex-col gap-1 px-4 py-3">
            {overrides.map((r) => (
              <li key={r.path} className="flex min-w-0 gap-2 font-mono text-[12px]">
                <span className="shrink-0 text-tx2">{r.path}</span>
                <span className="min-w-0 truncate text-tx">{showValue(r.value)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

const SWITCHES = [
  {
    key: 'allow_approvals',
    label: 'Controllers may approve gated actions',
    hint: 'The project controller can answer deploy/publish/delete approvals for you.',
  },
  {
    key: 'allow_security_changes',
    label: 'Controllers may change security settings',
    hint: 'gates, gate hooks, network, run_as, docker_in_run and the package policy.',
  },
] as const;
type SwitchKey = (typeof SWITCHES)[number]['key'];

const DURATIONS = ['60', '480', 'off'] as const;
const DURATION_LABELS = { '60': '1 h', '480': '8 h', off: 'Until turned off' } as const;

function switchState(doc: ConfigDocument | undefined, key: SwitchKey): { on: boolean; until: string | null } {
  const c = (doc?.effective as { controllers?: Record<string, unknown> } | undefined)?.controllers ?? {};
  const until = (c[`${key}_until`] as string | null | undefined) ?? null;
  const on = c[key] === true && (until === null || Date.parse(until) > Date.now());
  return { on, until };
}

function DangerZone({ project, doc }: { project: Project; doc: ConfigDocument | undefined }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [turningOn, setTurningOn] = useState<SwitchKey | null>(null);
  const [archiving, setArchiving] = useState(false);
  const danger = useQuery({ queryKey: ['config', 'danger'], queryFn: () => api.ops.getDangerSwitches() });
  const toggle = useMutation({
    mutationFn: (b: { switch: SwitchKey; on: boolean; password?: string; revert_after_minutes?: number | null }) =>
      api.ops.setDangerSwitch({ body: { ...b, project: project.id } }),
    onSuccess: (state) => {
      qc.setQueryData(['config', 'danger'], state);
      setTurningOn(null);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['config'] }),
  });
  const archive = useMutation({
    mutationFn: () => api.ops.archiveProject({ params: { id: project.id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      setArchiving(false);
      void navigate('/projects');
    },
  });
  return (
    <div className="flex flex-col gap-3">
      <Card className="border-red">
        <CardHeader title="Danger switches" />
        <p className="px-4 pt-3 text-[13px] text-red">{danger.data?.warning ?? ''}</p>
        <ul className="divide-y divide-bd">
          {SWITCHES.map((s) => {
            const st = switchState(doc, s.key);
            return (
              <li key={s.key} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-[13px] font-semibold">{s.label}</span>
                  <span className="text-[12px] text-tx3">{s.hint}</span>
                  {st.on ? (
                    <span className="text-[12px] text-red">
                      {st.until ? `On — turns off ${new Date(st.until).toLocaleString()}` : 'On until turned off'}
                    </span>
                  ) : null}
                </span>
                {st.on ? (
                  <Button
                    kind="danger"
                    disabled={toggle.isPending}
                    onClick={() => toggle.mutate({ switch: s.key, on: false })}
                  >
                    Turn off
                  </Button>
                ) : (
                  <Button kind="danger" onClick={() => setTurningOn(s.key)}>
                    Turn on…
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        {toggle.error && !turningOn ? (
          <p className="px-4 pb-3 text-[12px] text-red">{errorMessage(toggle.error)}</p>
        ) : null}
      </Card>
      <Card>
        <CardHeader title="Archive project" />
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <p className="min-w-0 flex-1 text-[13px] text-tx2">
            The scheduler stops starting runs; tasks, memory and history stay readable.
          </p>
          <Button kind="danger" disabled={project.status === 'archived'} onClick={() => setArchiving(true)}>
            {project.status === 'archived' ? 'Archived' : 'Archive…'}
          </Button>
        </div>
      </Card>
      {turningOn ? (
        <TurnOnDialog
          label={SWITCHES.find((s) => s.key === turningOn)!.label}
          warning={danger.data?.warning ?? ''}
          pending={toggle.isPending}
          error={toggle.error ? errorMessage(toggle.error) : null}
          onClose={() => {
            toggle.reset();
            setTurningOn(null);
          }}
          onConfirm={(password, minutes) =>
            toggle.mutate({ switch: turningOn, on: true, password, revert_after_minutes: minutes })
          }
        />
      ) : null}
      {archiving ? (
        <Dialog
          title={`Archive ${project.name}?`}
          onClose={() => setArchiving(false)}
          actions={
            <>
              <Button onClick={() => setArchiving(false)}>Cancel</Button>
              <Button kind="danger" disabled={archive.isPending} onClick={() => archive.mutate()}>
                Archive
              </Button>
            </>
          }
        >
          <p>No new runs start in an archived project. Running runs finish.</p>
          {archive.error ? <p className="mt-2 text-red">{errorMessage(archive.error)}</p> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

function TurnOnDialog({
  label,
  warning,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  label: string;
  warning: string;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (password: string, minutes: number | null) => void;
}) {
  const [password, setPassword] = useState('');
  const [dur, setDur] = useState<(typeof DURATIONS)[number]>('60');
  return (
    <Dialog
      title={`Turn on: ${label}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="danger"
            disabled={!password || pending}
            onClick={() => onConfirm(password, dur === 'off' ? null : Number(dur))}
          >
            Turn on
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-red">{warning}</p>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Turn off automatically after</span>
          <Segmented
            label="Duration"
            value={dur}
            options={DURATIONS}
            labels={DURATION_LABELS}
            onChange={(v) => setDur(v)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Owner password</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="h-9 w-full rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx max-md:h-11"
          />
        </label>
        {error ? <p className="text-red">{error}</p> : null}
      </div>
    </Dialog>
  );
}
