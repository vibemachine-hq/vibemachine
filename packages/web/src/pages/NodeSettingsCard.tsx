/**
 * Node settings (task VM-134): every resource, runtime, scheduling and maintenance knob of a node from the shared
 * catalog (`NODE_SETTINGS`), one group at a time — label, description, effective value, default and whether the owner
 * set it. Labels, taints and work windows are edited inline (tags); every other knob in a dialog that saves one key
 * through `PATCH /nodes/:id` `settings` (If-Match), where "Reset to default" sends null. Node settings are a ceiling:
 * project values above them are capped for this node's runs, with a note on the run.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  formatNodeSetting,
  NODE_SETTING_GROUPS,
  NODE_SETTINGS,
  nodeSettingDefaultText,
  nodeSettingIssue,
  type Node,
  type NodePatch,
  type NodeSettingGroup,
  type NodeSettingMeta,
} from '@vibem/shared';
import { Pencil } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { Card, CardHeader, Pill } from '../ui/kit.js';
import { Button, Dialog, Segmented, TagListEditor } from './controls.js';
import { NodeMountsPanel } from './NodeMountsPanel.js';

/** The catalog groups plus Mounts & env (task VM-135), which has its own lists. */
type SettingsTab = NodeSettingGroup | 'mounts';
const TABS: readonly SettingsTab[] = [...NODE_SETTING_GROUPS, 'mounts'];
const GROUP_LABEL: Record<SettingsTab, string> = {
  resources: 'Resources',
  runtime: 'Runtime',
  scheduling: 'Scheduling',
  maintenance: 'Maintenance',
  mounts: 'Mounts & env',
};

const CAPACITY_DEFAULTS: Record<string, number> = Object.fromEntries(
  NODE_SETTINGS.filter((m) => m.storage === 'capacity').map((m) => [m.key, m.default as number]),
);

/** Whether the owner set this knob (else it shows its default). */
export function isSettingSet(
  node: Pick<Node, 'settings' | 'resources' | 'capacity' | 'labels' | 'taints' | 'work_windows' | 'status'>,
  meta: NodeSettingMeta,
): boolean {
  const [section, k] = meta.key.split('.') as [string, string];
  switch (meta.storage) {
    case 'settings':
      return node.settings?.[meta.key] !== undefined;
    case 'resource': {
      const s = section === 'per_run_max' ? 'limits_per_run_max' : (section as 'reserve' | 'allocatable');
      return (node.resources[s] as Record<string, unknown> | undefined)?.[k] !== undefined;
    }
    case 'capacity':
      return node.capacity[meta.key as 'max_runs'] !== CAPACITY_DEFAULTS[meta.key];
    default:
      if (meta.key === 'labels') return Object.keys(node.labels).length > 0;
      if (meta.key === 'status') return node.status !== 'ready';
      return node[meta.key as 'taints' | 'work_windows'].length > 0;
  }
}

/** The dialog's text for a value (lists one per line). */
export function settingText(meta: NodeSettingMeta, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join('\n');
  return String(value);
}

/**
 * The value a dialog's text means for a key, or an error. Empty text is null (the default) for keys whose default is
 * "none"/"no limit"; `enum_list` values come from the checkboxes, booleans and enums from their controls.
 */
export function parseSettingInput(meta: NodeSettingMeta, text: string): { value: unknown } | { error: string } {
  const t = text.trim();
  let value: unknown;
  switch (meta.type) {
    case 'number':
    case 'int':
      if (t === '') {
        if (meta.default !== null) return { error: 'Enter a number, or reset to the default.' };
        value = null;
      } else {
        value = Number(t);
        if (!Number.isFinite(value)) return { error: `${t} is not a number.` };
      }
      break;
    case 'string':
      value = t === '' ? null : t;
      break;
    case 'string_list':
      value = t
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      break;
    case 'boolean':
      value = t === 'true';
      break;
    default:
      value = t;
  }
  const problem = nodeSettingIssue(meta.key, value);
  return problem ? { error: problem } : { value };
}

export function NodeSettingsCard({
  node: n,
  initialGroup = 'resources',
}: {
  node: Node;
  /** The group shown first (tests, links). */
  initialGroup?: SettingsTab;
}) {
  const qc = useQueryClient();
  const [group, setGroup] = useState<SettingsTab>(initialGroup);
  const [editing, setEditing] = useState<NodeSettingMeta | null>(null);
  const patch = useMutation({
    mutationFn: (body: NodePatch) =>
      api.ops.patchNode({ params: { id: n.id }, body }, { ifVersion: n.version }) as Promise<Node>,
    onSuccess: (updated) => {
      qc.setQueryData(['nodes', 'detail', n.id], updated);
      void qc.invalidateQueries({ queryKey: ['nodes'] });
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['nodes'] }),
  });
  const rows = NODE_SETTINGS.filter((m) => m.group === group);
  return (
    <Card>
      <CardHeader title="Settings" right={<span className="max-md:hidden">a ceiling for this node’s runs</span>} />
      <div className="overflow-x-auto border-b border-bd px-4 py-2">
        <Segmented label="Settings group" value={group} options={TABS} labels={GROUP_LABEL} onChange={setGroup} />
      </div>
      {patch.error && !editing ? (
        <p className="border-b border-bd px-4 py-2 text-[12px] text-red">
          {patch.error instanceof ApiError && patch.error.code === 'version_conflict'
            ? 'The node changed meanwhile — reloaded, try again.'
            : errorMessage(patch.error)}
        </p>
      ) : null}
      {group === 'mounts' ? <NodeMountsPanel node={n} /> : null}
      <ul className="divide-y divide-bd" data-testid="node-settings" hidden={group === 'mounts'}>
        {rows.map((m) => (
          <SettingRow
            key={m.key}
            node={n}
            meta={m}
            busy={patch.isPending}
            onEdit={() => setEditing(m)}
            onSave={(body) => patch.mutate(body)}
          />
        ))}
      </ul>
      {editing ? (
        <SettingDialog
          node={n}
          meta={editing}
          onClose={() => setEditing(null)}
          save={(value) => patch.mutateAsync({ settings: { [editing.key]: value } }).then(() => setEditing(null))}
          error={patch.error}
          busy={patch.isPending}
        />
      ) : null}
    </Card>
  );
}

function SettingRow({
  node: n,
  meta: m,
  busy,
  onEdit,
  onSave,
}: {
  node: Node;
  meta: NodeSettingMeta;
  busy: boolean;
  onEdit: () => void;
  onSave: (body: NodePatch) => void;
}) {
  const value = n.effective_settings?.[m.key];
  const set = isSettingSet(n, m);
  const head = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="text-[13px] font-[600] text-tx">{m.label}</span>
      <code className="text-[11px] break-all text-tx3">{m.key}</code>
      {set ? <Pill tone="blue">set</Pill> : null}
    </div>
  );
  const desc = <p className="mt-0.5 text-[12px] text-tx2">{m.description}</p>;
  const def = (
    <p className="mt-0.5 text-[11px] text-tx3">
      default {nodeSettingDefaultText(m)} · applies to {m.applies}
    </p>
  );
  // Tags inline for the scheduling lists, like before (task 71).
  if (m.key === 'labels' || m.key === 'taints' || m.key === 'work_windows') {
    const items =
      m.key === 'labels'
        ? Object.entries(n.labels).map(([k, v]) => `${k}=${v}`)
        : m.key === 'taints'
          ? n.taints
          : n.work_windows;
    return (
      <li className="px-4 py-2.5" data-key={m.key}>
        {head}
        {desc}
        <div className="mt-1.5">
          <TagListEditor
            label={`Add ${m.label.toLowerCase().replace(/s$/, '')}`}
            taint={m.key === 'taints'}
            items={items}
            placeholder={m.patternHint ?? (m.key === 'labels' ? 'e.g. gpu=nvidia' : '')}
            validate={(v, list) => {
              if (list.includes(v)) return 'already there';
              if (m.key === 'labels') return /^[^=\s]+=[^\s]*$/.test(v) ? null : 'expected key=value';
              return nodeSettingIssue(m.key, [v]);
            }}
            busy={busy}
            onSave={(list) =>
              onSave(
                m.key === 'labels'
                  ? {
                      labels: Object.fromEntries(
                        list.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
                      ),
                    }
                  : { settings: { [m.key]: list } },
              )
            }
          />
        </div>
        {m.key === 'work_windows' && n.work_windows.length === 0 ? (
          <p className="mt-1 text-[12px] text-tx3">No windows: available any time.</p>
        ) : null}
      </li>
    );
  }
  return (
    <li className="flex items-start gap-3 px-4 py-2.5 max-md:flex-col max-md:gap-1.5" data-key={m.key}>
      <div className="min-w-0 flex-1">
        {head}
        {desc}
        {def}
      </div>
      <div className="flex shrink-0 items-center gap-2 max-md:w-full max-md:justify-between">
        <span
          className="max-w-[260px] truncate font-mono text-[13px] text-tx max-md:max-w-none max-md:break-words max-md:whitespace-normal"
          title={formatNodeSetting(m, value)}
        >
          {m.type === 'status' ? String(value ?? n.status) : formatNodeSetting(m, value)}
        </span>
        {m.type === 'status' ? (
          <span className="text-[11px] text-tx3">Cordon / Drain above</span>
        ) : (
          <Button square label={`Edit ${m.label}`} title="Edit" onClick={onEdit}>
            <Pencil size={14} aria-hidden="true" />
          </Button>
        )}
      </div>
    </li>
  );
}

const INPUT =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 font-mono text-[13px] text-tx hover:border-tx3 max-md:h-11';

function SettingDialog({
  node: n,
  meta: m,
  onClose,
  save,
  error,
  busy,
}: {
  node: Node;
  meta: NodeSettingMeta;
  onClose: () => void;
  save: (value: unknown) => Promise<void>;
  error: unknown;
  busy: boolean;
}) {
  const current = n.effective_settings?.[m.key];
  const set = isSettingSet(n, m);
  // An unset knob with a computed default ("detected total minus reserve") starts empty, its default as placeholder.
  const [text, setText] = useState(() =>
    m.type === 'boolean' ? String(current ?? m.default) : set || m.default !== null ? settingText(m, current) : '',
  );
  const [list, setList] = useState<string[]>(() => (Array.isArray(current) ? (current as string[]) : []));
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (m.type === 'enum_list') {
      const issue = nodeSettingIssue(m.key, list);
      if (issue) return setProblem(issue);
      setProblem(null);
      void save(list).catch(() => undefined);
      return;
    }
    const parsed = parseSettingInput(m, text);
    if ('error' in parsed) return setProblem(parsed.error);
    setProblem(null);
    void save(parsed.value).catch(() => undefined);
  };
  let control;
  switch (m.type) {
    case 'boolean':
      control = (
        <Segmented
          label={m.label}
          value={text}
          options={['true', 'false']}
          labels={{ true: 'Yes', false: 'No' }}
          onChange={setText}
        />
      );
      break;
    case 'enum':
      control = <Segmented label={m.label} value={text} options={m.options as string[]} onChange={setText} />;
      break;
    case 'enum_list':
      control = (
        <div className="flex flex-wrap gap-x-4 gap-y-2" role="group" aria-label={m.label}>
          {m.options!.map((o) => (
            <label key={o} className="inline-flex items-center gap-1.5 text-[13px] text-tx max-md:h-11">
              <input
                type="checkbox"
                checked={list.includes(o)}
                onChange={(e) => setList(e.target.checked ? [...list, o] : list.filter((x) => x !== o))}
              />
              {o}
            </label>
          ))}
        </div>
      );
      break;
    case 'string_list':
      control = (
        <textarea
          className={`${INPUT} h-24 py-1.5 max-md:h-28`}
          value={text}
          placeholder={m.patternHint ? `one per line: ${m.patternHint}` : 'one per line'}
          onChange={(e) => setText(e.target.value)}
        />
      );
      break;
    default:
      control = (
        <div className="flex items-center gap-2">
          <input
            className={INPUT}
            value={text}
            autoFocus
            inputMode={m.type === 'number' || m.type === 'int' ? 'decimal' : undefined}
            placeholder={m.default === null ? nodeSettingDefaultText(m) : (m.patternHint ?? '')}
            onChange={(e) => setText(e.target.value)}
          />
          {m.unit ? <span className="shrink-0 text-[12px] text-tx3">{m.unit}</span> : null}
        </div>
      );
  }
  return (
    <Dialog
      title={m.label}
      onClose={onClose}
      actions={
        <>
          {set ? (
            <Button disabled={busy} onClick={() => void save(null).catch(() => undefined)}>
              Reset to default
            </Button>
          ) : null}
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy} onClick={() => submit()}>
            Save
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-2.5" onSubmit={submit}>
        <p className="text-[12px] text-tx2">{m.description}</p>
        <code className="text-[11px] break-all text-tx3">{m.key}</code>
        {control}
        <p className="text-[12px] text-tx3">
          Now <span className="font-mono text-tx2">{formatNodeSetting(m, current)}</span> · default{' '}
          {nodeSettingDefaultText(m)}
          {m.min !== undefined && m.max !== undefined ? ` · ${m.min}–${m.max}${m.unit ? ` ${m.unit}` : ''}` : ''}.
          Applies to {m.applies}.
        </p>
        {problem ? <p className="text-[13px] text-red">{problem}</p> : null}
        {!problem && error ? <p className="text-[13px] text-red">{errorMessage(error)}</p> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
