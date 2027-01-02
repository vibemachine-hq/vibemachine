/**
 * "Repository settings" of an opened repo (VM-3192; API and CLI: VM-3188): what its git host has set, and the dialog
 * that changes it in three steps: edit, the difference (a dry run, nothing is sent), the result of each setting.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Project,
  Repo,
  RepoRulesetSpec,
  RepoSettingKey,
  RepoSettings,
  RepoSettingsResult,
  RepoSettingState,
  RepoSettingsView,
} from '@vibem/shared';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { PROVIDER_KIND } from '../../ui/git.js';
import { ErrorLine, Pill, QueryLoadError, QueryRefreshError } from '../../ui/kit.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';
import { AREA } from '../../ui/fields.js';
import { Button, Dialog, INPUT } from '../controls.js';
import { CiFields, RulesetFields, SwitchField } from './HostSettingsCi.js';
import {
  CI_SETTINGS,
  ciText,
  draftChange,
  draftLeft,
  itemKey,
  itemLabel,
  makesPublic,
  MERGE_SWITCHES,
  notApplied,
  OUTCOME,
  resultLine,
  rulesetDiff,
  settingLabel,
  SWITCHES,
  toApply,
  valueText,
  withoutValue,
  type SettingItem,
  type SettingsDraft,
  type SettingsProblems,
} from './hostSettings.js';
import { httpHref, WRAP } from './repoHost.js';

export const hostSettingsKey = (projectId: string, repoId: string) =>
  ['repo-host', 'settings', projectId, repoId] as const;

const hostName = (v: Pick<RepoSettingsView, 'provider'>) => PROVIDER_KIND[v.provider] ?? v.provider;

/** Nothing for a repo its git host does not serve for the project: VibeMachine has no access to its settings. */
export function HostSettings({ project, repo }: { project: Pick<Project, 'id'>; repo: Repo }) {
  return repo.remote && repo.provider_access ? <HostSettingsInner project={project} repo={repo} /> : null;
}

function HostSettingsInner({ project, repo }: { project: Pick<Project, 'id'>; repo: Repo }) {
  const [editing, setEditing] = useState(false);
  const me = useMe().data;
  const q = useQuery({
    // The remote too: after it changed, the old repo's settings are not this one's.
    queryKey: [...hostSettingsKey(project.id, repo.id), repo.remote],
    staleTime: 60_000,
    queryFn: () => api.ops.getRepoSettings({ params: { id: project.id, repo: repo.id } }) as Promise<RepoSettingsView>,
  });
  const view = q.data;
  const supported = view?.settings.some((s) => s.state !== 'unsupported') ?? false;
  const refused =
    repo.role === 'reference' ? 'A reference repo is only read.' : me && me.scope !== 'owner' ? NOT_ALLOWED : null;
  return (
    <section
      className="flex min-w-0 flex-col gap-2 border-t border-bd px-4 py-3 text-[13px]"
      aria-label={`Repository settings of ${repo.name}`}
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <h3 className="font-semibold">Repository settings</h3>
          {view ? (
            <span className={`text-[12px] text-tx3 ${WRAP}`}>{`${view.remote_name} on ${hostName(view)}`}</span>
          ) : null}
        </div>
        {supported && !refused ? <Button onClick={() => setEditing(true)}>Edit settings…</Button> : null}
      </div>
      {supported && refused ? <p className="text-[12px] text-tx3">{refused}</p> : null}
      {view ? (
        <>
          <QueryRefreshError what="the repository settings" q={q} />
          <SettingsSummary view={view} />
        </>
      ) : q.error ? (
        <div className="-mx-4 -my-3">
          <QueryLoadError what="the repository settings" q={q} />
        </div>
      ) : (
        <p className="text-[12px] text-tx3">Asking the git host…</p>
      )}
      {editing && view ? (
        <HostSettingsDialog project={project} repo={repo} view={view} onClose={() => setEditing(false)} />
      ) : null}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-2">
      <dt className="text-tx3">{label}</dt>
      <dd className={`text-tx2 ${WRAP}`}>{children}</dd>
    </div>
  );
}

export function SettingsSummary({ view }: { view: RepoSettingsView }) {
  const ok = new Map(view.settings.filter((s) => s.state === 'ok').map((s) => [s.setting, s.value]));
  if (view.settings.every((s) => s.state === 'unsupported')) {
    return (
      <p className={`text-[12px] text-tx3 ${WRAP}`}>
        {`VibeMachine cannot read or change repository settings on ${hostName(view)}. Change them there.`}
      </p>
    );
  }
  const text = (key: RepoSettingKey) =>
    ok.has(key) ? <Row label={settingLabel(key)}>{valueText(ok.get(key)!)}</Row> : null;
  const switches = (label: string, keys: readonly RepoSettingKey[], say = valueText) => {
    const shown = keys.filter((k) => ok.has(k));
    return shown.length ? (
      <Row label={label}>
        <span className="flex flex-wrap gap-x-3">
          {shown.map((k) => (
            <span key={k}>
              {`${settingLabel(k)}: `}
              <span className={ok.get(k) ? 'text-tx' : 'text-tx3'}>{say(ok.get(k)!)}</span>
            </span>
          ))}
        </span>
      </Row>
    ) : null;
  };
  const page = ok.get('homepage');
  const href = typeof page === 'string' ? httpHref(page) : null;
  return (
    <>
      <dl className="flex min-w-0 flex-col gap-1.5">
        {text('description')}
        {href ? (
          <Row label={settingLabel('homepage')}>
            <a href={href} target="_blank" rel="noreferrer" className="text-blue hover:underline">
              {String(page)}
            </a>
          </Row>
        ) : (
          text('homepage')
        )}
        {text('topics')}
        {text('visibility')}
        {switches('Features', SWITCHES)}
        {switches('Merging', MERGE_SWITCHES)}
        {switches('CI', CI_SETTINGS, ciText)}
        {text('variables')}
        {text('secrets')}
        {text('rulesets')}
      </dl>
      <WithoutValue settings={view.settings} />
    </>
  );
}

/** The settings the host does not have or does not show, each with the reason. */
function WithoutValue({ settings }: { settings: readonly RepoSettingState[] }) {
  const groups = withoutValue(settings);
  return groups.length ? (
    <ul className="flex min-w-0 flex-col gap-1 text-[12px] text-tx3">
      {groups.map((g) => (
        <li key={`${g.state} ${g.reason}`} className={WRAP}>
          <span className="text-tx2">{g.settings.map(settingLabel).join(', ')}</span>
          {`: ${g.state === 'unsupported' ? 'not supported' : 'not shown'}${g.reason ? ` (${g.reason})` : ''}`}
        </li>
      ))}
    </ul>
  ) : null;
}

function HostSettingsDialog({
  project,
  repo,
  view,
  onClose,
}: {
  project: Pick<Project, 'id'>;
  repo: Repo;
  view: RepoSettingsView;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<SettingsDraft>({});
  const call = (settings: RepoSettings, dry_run: boolean) =>
    api.ops.changeRepoSettings({
      params: { id: project.id, repo: repo.id },
      body: { settings, dry_run },
    }) as Promise<RepoSettingsResult>;
  const check = useMutation({ mutationFn: (settings: RepoSettings) => call(settings, true) });
  const apply = useMutation({
    mutationFn: (settings: RepoSettings) => call(settings, false),
    // Without an answer too: the host may have taken a part of it.
    onSettled: () => qc.invalidateQueries({ queryKey: hostSettingsKey(project.id, repo.id) }),
  });
  const { settings, problems } = draftChange(view.settings, draft);
  const result = apply.data ?? null;
  const review = result ? null : (check.data ?? null);
  const sends = review ? toApply(review.items, check.variables ?? {}) : {};
  const nothing = Object.keys(sends).length === 0;
  const open = review ? makesPublic(review.items) : false;
  const back = () => {
    if (result) setDraft(draftLeft(draft, result.items));
    check.reset();
    apply.reset();
  };
  const host = hostName(view);
  const error = apply.error ?? check.error;
  return (
    <Dialog
      size="form"
      title={
        result
          ? `Result for ${repo.name}`
          : review
            ? `Review the changes of ${repo.name}`
            : `Repository settings of ${repo.name}`
      }
      // The answer names what was refused: it is not closed away while the host is asked.
      onClose={() => (apply.isPending ? undefined : onClose())}
      error={error ? <ErrorLine className="text-[12px]">{errorMessage(error)}</ErrorLine> : null}
      actions={
        result ? (
          <>
            {notApplied(result.items).length ? <Button onClick={back}>Edit again</Button> : null}
            <Button kind="primary" onClick={onClose}>
              Done
            </Button>
          </>
        ) : review ? (
          <>
            <Button disabled={apply.isPending} onClick={back}>
              Back
            </Button>
            <Button
              kind={open ? 'danger' : 'primary'}
              disabled={nothing || apply.isPending}
              onClick={() => apply.mutate(sends)}
            >
              {apply.isPending ? 'Applying…' : open ? 'Make public and apply' : 'Apply'}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              kind="primary"
              disabled={!Object.keys(settings).length || Object.keys(problems).length > 0 || check.isPending}
              onClick={() => check.mutate(settings)}
            >
              {check.isPending ? 'Comparing…' : 'Review changes'}
            </Button>
          </>
        )
      }
    >
      {result ? (
        <ChangeList key="result" items={result.items} intro={resultLine(result.items)} />
      ) : review ? (
        <>
          <ChangeList
            key="review"
            items={review.items}
            intro={
              nothing
                ? `Nothing to apply: ${host} has these values already or does not support them.`
                : `Nothing is sent to ${host} yet. Settings not listed stay as they are.`
            }
          />
          {open ? (
            <p className="mt-3 text-[12px] text-red">
              Everyone on the internet can then read this repository: its code, its whole history, issues and pull
              requests.
            </p>
          ) : null}
        </>
      ) : (
        <SettingsForm
          view={view}
          draft={draft}
          problems={problems}
          projectId={project.id}
          disabled={check.isPending}
          onChange={(key, value) => setDraft((d) => ({ ...d, [key]: value }))}
        />
      )}
    </Dialog>
  );
}

export function SettingsForm({
  view,
  draft,
  problems,
  projectId,
  disabled = false,
  onChange,
}: {
  view: RepoSettingsView;
  draft: SettingsDraft;
  problems: SettingsProblems;
  /** Whose vault secrets may fill a CI secret. */
  projectId: string;
  disabled?: boolean;
  onChange: <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => void;
}) {
  const id = useId();
  const states = new Map(view.settings.map((s) => [s.setting, s]));
  /** The state of a setting that has a field. */
  const has = (key: RepoSettingKey) => {
    const s = states.get(key);
    return s && s.state !== 'unsupported' ? s : null;
  };
  const textValue = (s: RepoSettingState): string => {
    const d = draft[s.setting];
    if (typeof d === 'string') return d;
    return s.value === null ? '' : Array.isArray(s.value) ? s.value.join(', ') : String(s.value);
  };
  const field = (
    key: RepoSettingKey,
    hint: string | null,
    render: (s: RepoSettingState, props: object) => ReactNode,
  ) => {
    const s = has(key);
    if (!s) return null;
    const note = s.state === 'unreadable' ? 'The host does not show the value now; left empty, it stays.' : hint;
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${id}-${key}`} className="text-[12px] text-tx3">
          {settingLabel(key)}
        </label>
        {render(s, {
          id: `${id}-${key}`,
          disabled,
          'aria-invalid': problems[key] ? true : undefined,
          'aria-describedby': problems[key] || note ? `${id}-${key}-hint` : undefined,
        })}
        {problems[key] || note ? (
          <span id={`${id}-${key}-hint`} className={`text-[11px] ${problems[key] ? 'text-red' : 'text-tx3'} ${WRAP}`}>
            {problems[key] ?? note}
          </span>
        ) : null}
      </div>
    );
  };
  const line = (key: 'homepage' | 'topics', hint: string) =>
    field(key, hint, (s, props) => (
      <input
        {...props}
        type="text"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        {...(key === 'homepage' ? { maxLength: 255 } : {})}
        value={textValue(s)}
        onChange={(e) => onChange(key, e.target.value)}
        className={INPUT}
      />
    ));
  const toggles = (legend: string, keys: readonly (typeof SWITCHES | typeof MERGE_SWITCHES)[number][]) => {
    const shown = keys.filter(has);
    return shown.length ? (
      <fieldset className="flex min-w-0 flex-col gap-1">
        <legend className="mb-1 text-[12px] text-tx3">{legend}</legend>
        {shown.map((k) => (
          <SwitchField key={k} state={has(k)!} draft={draft[k]} disabled={disabled} onChange={(v) => onChange(k, v)} />
        ))}
      </fieldset>
    ) : null;
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {field('description', null, (s, props) => (
        <textarea
          {...props}
          rows={3}
          maxLength={350}
          value={textValue(s)}
          // One line at the host: a pasted line break becomes a space.
          onChange={(e) => onChange('description', e.target.value.replace(/[\r\n\t]+/g, ' '))}
          className={AREA}
        />
      ))}
      {line('homepage', 'Shown beside the description, e.g. https://example.com. Empty for none.')}
      {line('topics', 'Separated by commas or spaces.')}
      {field(
        'visibility',
        'Internal: everyone signed in at the host or of the enterprise; few hosts have it.',
        (s, props) => (
          <select
            {...props}
            value={textValue(s)}
            onChange={(e) => onChange('visibility', e.target.value || undefined)}
            className={INPUT}
          >
            {s.state === 'unreadable' ? <option value="">Not shown; leave it</option> : null}
            <option value="private">Private</option>
            <option value="internal">Internal</option>
            <option value="public">Public</option>
          </select>
        ),
      )}
      {toggles('Features', SWITCHES)}
      {toggles('Merging pull requests at the host', MERGE_SWITCHES)}
      <CiFields
        states={view.settings}
        draft={draft}
        problems={problems}
        projectId={projectId}
        disabled={disabled}
        onChange={onChange}
      />
      <RulesetFields
        states={view.settings}
        draft={draft}
        problem={problems.rulesets}
        disabled={disabled}
        onChange={(v) => onChange('rulesets', v)}
      />
      <WithoutValue settings={view.settings} />
    </div>
  );
}

export function ChangeList({ items, intro }: { items: readonly SettingItem[]; intro: string }) {
  const top = useRef<HTMLDivElement>(null);
  // The step before may have been scrolled down: a new one starts with what it says, not in the middle of its list.
  useEffect(() => {
    top.current?.scrollIntoView?.({ block: 'start' });
  }, []);
  return (
    <div ref={top} className="flex min-w-0 scroll-mt-4 flex-col gap-2 text-[13px]">
      <p role="status" className="text-tx2">
        {intro}
      </p>
      <ul className="flex min-w-0 flex-col divide-y divide-bd rounded-md border border-bd" aria-label="Settings">
        {items.map((i) => (
          <li key={itemKey(i)} className="flex min-w-0 flex-col gap-1 px-3 py-2">
            <span className="flex min-w-0 items-center justify-between gap-2">
              <span className={`font-semibold ${WRAP}`}>{itemLabel(i)}</span>
              <Pill tone={OUTCOME[i.outcome].tone}>{OUTCOME[i.outcome].text}</Pill>
            </span>
            <Difference item={i} />
            {i.reason ? (
              <span className={`text-[12px] ${i.outcome === 'refused' ? 'text-red' : 'text-tx3'} ${WRAP}`}>
                {i.reason}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Difference({ item: { setting, name, from, to, outcome, reason } }: { item: SettingItem }) {
  if (setting === 'rulesets' && to && outcome !== 'unchanged') {
    const lines = rulesetDiff(from as RepoRulesetSpec | null, to as RepoRulesetSpec);
    return (
      <ul className={`flex flex-col gap-0.5 text-[12px] text-tx ${WRAP}`}>
        {lines.map((l, i) => (
          <li key={i} className={WRAP}>
            {l}
          </li>
        ))}
      </ul>
    );
  }
  const text = (v: SettingItem['to']) => {
    // Of an entry, no value means there is none, unless the host hides them (then it says so in the reason).
    if (v === null && name !== null) return reason && outcome === 'would_change' ? 'not shown' : 'not set';
    if (setting === 'variables' && v === '') return 'empty';
    return setting.startsWith('ci_') ? ciText(v) : valueText(v);
  };
  if (outcome === 'unchanged') return <span className={`text-[12px] text-tx2 ${WRAP}`}>{text(to)}</span>;
  // Of a list only what comes and goes.
  if (Array.isArray(from) && Array.isArray(to)) {
    const [had, has] = [from.map((x) => valueText(x)), to.map((x) => valueText(x))];
    const added = has.filter((t) => !had.includes(t));
    const removed = had.filter((t) => !has.includes(t));
    return (
      <span className={`flex flex-col text-[12px] ${WRAP}`}>
        {removed.length ? <span className="text-tx3">{`Remove: ${removed.join(', ')}`}</span> : null}
        {added.length ? <span className="text-tx">{`Add: ${added.join(', ')}`}</span> : null}
      </span>
    );
  }
  return (
    <span className={`text-[12px] ${WRAP}`}>
      <span className="text-tx3">{text(from)}</span>
      <span className="text-tx3" aria-hidden="true">
        {' → '}
      </span>
      <span className="sr-only"> becomes </span>
      <span className="text-tx">{to === null ? 'removed' : text(to)}</span>
    </span>
  );
}
