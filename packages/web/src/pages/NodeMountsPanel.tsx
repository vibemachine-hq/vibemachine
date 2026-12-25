/**
 * Node Settings → Mounts & env (task VM-135): host paths and env vars the node passes into runs of their scope. The
 * node's own mounts (`/vibem/tools`, `/vibem/cache`) are listed read-only; the owner's are added in a dialog (ro by
 * default, rw with a warning) and removed after a confirmation. Paths and names are checked here with the shared rules
 * first; the master repeats the check (400) and the node re-checks the real path before every run.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  nodeMountPresence,
  NODE_BUILTIN_MOUNTS,
  NODE_RUN_MODES,
  nodeEnvNameProblem,
  nodeMountSourceProblem,
  nodeMountTargetProblem,
  nodeScopeLabel,
  type Node,
  type NodeEnvVar,
  type NodeMount,
  type NodeMountScope,
  type NodeRunMode,
  type Project,
  parseExternalSecretRef,
} from '@vibem/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api.js';
import { ErrorLine, Pill } from '../ui/kit.js';
import { useCatalogText, useErrorText } from '../ui/simple.js';
import { Button, Dialog, Segmented } from './controls.js';
import { INPUT as FORM_INPUT } from '../ui/fields.js';
import { useProjects } from '../ui/projects.js';
import { allowedIds, choiceOf, noneChosen, ProjectsField, type ProjectChoice } from '../ui/ProjectsField.js';

const INPUT = `${FORM_INPUT} font-mono`;

/** The API takes slugs too, and the list prints a scope as it is stored: slugs read better there than ids. */
function scopeOf(
  choice: ProjectChoice,
  modes: NodeRunMode[],
  projects: readonly Project[] | undefined,
): NodeMountScope {
  const p = allowedIds(choice).map((id) => projects?.find((x) => x.id === id)?.slug ?? id);
  return { ...(p.length ? { projects: p } : {}), ...(modes.length ? { modes } : {}) };
}

export function NodeMountsPanel({ node: n }: { node: Node }) {
  const errorText = useErrorText();
  const words = useCatalogText();
  const qc = useQueryClient();
  const [dialog, setDialog] = useState<
    | { kind: 'mount' }
    | { kind: 'env' }
    | { kind: 'rm-mount'; mount: NodeMount }
    | { kind: 'rm-env'; env: NodeEnvVar }
    | null
  >(null);
  const done = (updated: Node) => {
    qc.setQueryData(['nodes', 'detail', n.id], updated);
    void qc.invalidateQueries({ queryKey: ['nodes'] });
    setDialog(null);
  };
  const change = useMutation({
    mutationFn: (op: () => Promise<unknown>) => op() as Promise<Node>,
    onSuccess: done,
  });
  const close = () => {
    change.reset();
    setDialog(null);
  };
  const mounts = n.mounts ?? [];
  const env = n.env ?? [];
  return (
    <div data-testid="node-mounts">
      <section className="border-b border-bd">
        <div className="flex items-center justify-between gap-2 px-4 pt-2.5">
          <h3 className="text-[13px] font-[650] text-tx">Mounts</h3>
          <Button onClick={() => setDialog({ kind: 'mount' })}>
            <Plus size={14} aria-hidden="true" /> Add mount
          </Button>
        </div>
        <p className="px-4 pt-1 text-[12px] text-tx2">
          {words(
            'Host paths of this node in runs of their scope. Read-only unless rw; logins, system trees and the Docker socket are never mounted. The node reports whether it finds each path; runs of the scope skip this node while a required one is missing.',
          )}
        </p>
        <ul className="mt-1.5 divide-y divide-bd">
          {NODE_BUILTIN_MOUNTS.map((m) => (
            <li key={m.target} className="flex items-start gap-3 px-4 py-2 max-md:flex-col max-md:gap-1">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <code className="text-[13px] break-all text-tx">{m.target}</code>
                  <Pill tone={m.mode === 'rw' ? 'yellow' : 'gray'}>{m.mode}</Pill>
                  <Pill tone="tx3">built in</Pill>
                </div>
                <p className="mt-0.5 text-[12px] text-tx3">{m.description} · every run · not editable</p>
              </div>
            </li>
          ))}
          {mounts.map((m) => (
            <li
              key={m.id}
              className="flex items-start gap-3 px-4 py-2 max-md:flex-col max-md:gap-1.5"
              data-mount={m.id}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <code className="text-[13px] break-all text-tx">{m.source}</code>
                  <span className="text-tx3">→</span>
                  <code className="text-[13px] break-all text-tx">{m.target}</code>
                  <Pill tone={m.mode === 'rw' ? 'yellow' : 'gray'}>{m.mode}</Pill>
                  {m.required ? <Pill tone="blue">required</Pill> : null}
                  <PresencePill node={n} source={m.source} />
                </div>
                <p className="mt-0.5 text-[12px] break-words text-tx3">
                  {[m.id, nodeScopeLabel(m.scope), m.required ? null : 'skipped when missing', m.description]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
              <Button
                square
                kind="danger"
                label={`Remove mount ${m.target}`}
                title="Remove"
                onClick={() => setDialog({ kind: 'rm-mount', mount: m })}
              >
                <Trash2 size={14} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
        {mounts.length === 0 ? <p className="px-4 pb-2.5 text-[12px] text-tx3">No mounts of your own yet.</p> : null}
      </section>
      <section>
        <div className="flex items-center justify-between gap-2 px-4 pt-2.5">
          <h3 className="text-[13px] font-[650] text-tx">Env vars</h3>
          <Button onClick={() => setDialog({ kind: 'env' })}>
            <Plus size={14} aria-hidden="true" /> Add env var
          </Button>
        </div>
        <p className="px-4 pt-1 text-[12px] text-tx2">
          Variables in runs of their scope. A secret comes from the vault and only reaches runs of projects it is scoped
          to; the run’s own variables win over these.
        </p>
        <ul className="mt-1.5 divide-y divide-bd">
          {env.map((e) => (
            <li
              key={e.name}
              className="flex items-start gap-3 px-4 py-2 max-md:flex-col max-md:gap-1.5"
              data-env={e.name}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <code className="text-[13px] font-[600] break-all text-tx">{e.name}</code>
                  {e.secret ? (
                    // A ref into a secrets integration is long (VM-1221): it wraps instead of overflowing on phones.
                    <Pill tone="teal" wrap>{`secret ${e.secret}`}</Pill>
                  ) : (
                    <code className="text-[13px] break-all text-tx2">{e.value || '""'}</code>
                  )}
                </div>
                <p className="mt-0.5 text-[12px] text-tx3">{nodeScopeLabel(e.scope)}</p>
              </div>
              <Button
                square
                kind="danger"
                label={`Remove env var ${e.name}`}
                title="Remove"
                onClick={() => setDialog({ kind: 'rm-env', env: e })}
              >
                <Trash2 size={14} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
        {env.length === 0 ? <p className="px-4 pb-2.5 text-[12px] text-tx3">No env vars yet.</p> : null}
      </section>
      {dialog?.kind === 'mount' ? (
        <MountDialog
          onClose={close}
          busy={change.isPending}
          error={change.error}
          save={(body) => change.mutate(() => api.ops.addNodeMount({ params: { id: n.id }, body }))}
        />
      ) : null}
      {dialog?.kind === 'env' ? (
        <EnvDialog
          onClose={close}
          busy={change.isPending}
          error={change.error}
          taken={env.map((e) => e.name)}
          save={(name, body) => change.mutate(() => api.ops.setNodeEnv({ params: { id: n.id, name }, body }))}
        />
      ) : null}
      {dialog?.kind === 'rm-mount' || dialog?.kind === 'rm-env' ? (
        <Dialog
          title={dialog.kind === 'rm-mount' ? 'Remove mount' : 'Remove env var'}
          onClose={close}
          actions={
            <>
              <Button onClick={close}>Cancel</Button>
              <Button
                kind="danger"
                disabled={change.isPending}
                onClick={() =>
                  change.mutate(() =>
                    dialog.kind === 'rm-mount'
                      ? api.ops.removeNodeMount({ params: { id: n.id, mount: dialog.mount.id } })
                      : api.ops.unsetNodeEnv({ params: { id: n.id, name: dialog.env.name } }),
                  )
                }
              >
                Remove
              </Button>
            </>
          }
        >
          <p className="break-words">
            {dialog.kind === 'rm-mount'
              ? `New runs on ${n.name} no longer get ${dialog.mount.source} at ${dialog.mount.target}. Running ones keep it until they end.`
              : `New runs on ${n.name} no longer get ${dialog.env.name}. Running ones keep it until they end.`}
          </p>
          {change.error ? <ErrorLine className="mt-2 text-[13px]">{errorText(change.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

function ScopeFields({
  projects,
  setProjects,
  modes,
  setModes,
}: {
  projects: ProjectChoice;
  setProjects: (v: ProjectChoice) => void;
  modes: NodeRunMode[];
  setModes: (v: NodeRunMode[]) => void;
}) {
  return (
    <>
      <ProjectsField choice={projects} onChange={setProjects} />
      <div className="flex flex-col gap-1">
        <span className="text-[12px] text-tx3">Modes (none ticked = all)</span>
        <div className="flex flex-wrap gap-x-4 gap-y-1" role="group" aria-label="Modes">
          {NODE_RUN_MODES.map((o) => (
            <label key={o} className="inline-flex items-center gap-1.5 text-[13px] text-tx max-md:h-11">
              <input
                type="checkbox"
                checked={modes.includes(o)}
                onChange={(e) => setModes(e.target.checked ? [...modes, o] : modes.filter((x) => x !== o))}
              />
              {o}
            </label>
          ))}
        </div>
      </div>
    </>
  );
}

function MountDialog({
  onClose,
  save,
  busy,
  error,
}: {
  onClose: () => void;
  save: (body: {
    source: string;
    target?: string;
    mode: 'ro' | 'rw';
    required: boolean;
    scope: NodeMountScope;
    description?: string;
  }) => void;
  busy: boolean;
  error: unknown;
}) {
  const errorText = useErrorText();
  const words = useCatalogText();
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const [mode, setMode] = useState<'ro' | 'rw'>('ro');
  const [required, setRequired] = useState(false);
  const [projects, setProjects] = useState<ProjectChoice>(choiceOf([]));
  const known = useProjects().data;
  const [modes, setModes] = useState<NodeRunMode[]>([]);
  const [description, setDescription] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || noneChosen(projects)) return;
    const s = source.trim();
    const t = target.trim();
    const issue = nodeMountSourceProblem(s) ?? nodeMountTargetProblem(t || s);
    if (issue) return setProblem(issue);
    setProblem(null);
    save({
      source: s,
      ...(t ? { target: t } : {}),
      mode,
      required,
      scope: scopeOf(projects, modes, known),
      ...(description.trim() ? { description: description.trim() } : {}),
    });
  };
  return (
    <Dialog
      size="form"
      title="Add mount"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy || noneChosen(projects)} onClick={() => submit()}>
            Add
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-2.5" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">{words('Host path on the node')}</span>
          <input
            className={INPUT}
            value={source}
            autoFocus
            placeholder="/srv/models"
            onChange={(e) => {
              setSource(e.target.value);
              setProblem(null);
            }}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Path in runs (empty = the same)</span>
          <input
            className={INPUT}
            value={target}
            placeholder={source.trim() || '/data/models'}
            onChange={(e) => {
              setTarget(e.target.value);
              setProblem(null);
            }}
          />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <Segmented
            label="Access"
            value={mode}
            options={['ro', 'rw'] as const}
            labels={{ ro: 'Read-only', rw: 'Read-write' }}
            onChange={setMode}
          />
          <label className="inline-flex items-center gap-1.5 text-[13px] text-tx max-md:h-11">
            <input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} />
            Required
          </label>
        </div>
        {mode === 'rw' ? (
          <p className="text-[12px] text-yellow">
            Runs can change and delete files there. A controller asking for read-write needs your approval in the Inbox.
          </p>
        ) : null}
        <p className="text-[12px] text-tx3">
          {required
            ? words('A run of the scope fails before it starts when the path is missing on the node.')
            : words('Skipped (with a note in the run log) when the path is missing on the node.')}
        </p>
        <ScopeFields projects={projects} setProjects={setProjects} modes={modes} setModes={setModes} />
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Description (optional)</span>
          <input
            className={INPUT}
            value={description}
            maxLength={300}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        {problem ? <ErrorLine className="text-[13px] break-words">{problem}</ErrorLine> : null}
        {!problem && error ? <ErrorLine className="text-[13px] break-words">{errorText(error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function EnvDialog({
  onClose,
  save,
  busy,
  error,
  taken,
}: {
  onClose: () => void;
  save: (name: string, body: { value?: string; secret?: string; scope: NodeMountScope }) => void;
  busy: boolean;
  error: unknown;
  taken: string[];
}) {
  const errorText = useErrorText();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'value' | 'secret'>('value');
  const [value, setValue] = useState('');
  const [projects, setProjects] = useState<ProjectChoice>(choiceOf([]));
  const known = useProjects().data;
  const [modes, setModes] = useState<NodeRunMode[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || noneChosen(projects)) return;
    const nm = name.trim();
    const issue = nodeEnvNameProblem(nm);
    if (issue) return setProblem(issue);
    // A vault secret name, or an external ref into a secrets integration (VM-1221).
    if (kind === 'secret' && !/^[A-Z][A-Z0-9_]*$/.test(value.trim()) && !parseExternalSecretRef(value.trim())) {
      return setProblem('Enter the name of a vault secret (e.g. HF_TOKEN) or <integration>:<mount>/<path>#<key>.');
    }
    setProblem(null);
    save(nm, {
      ...(kind === 'secret' ? { secret: value.trim() } : { value }),
      scope: scopeOf(projects, modes, known),
    });
  };
  return (
    <Dialog
      size="form"
      title="Add env var"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy || noneChosen(projects)} onClick={() => submit()}>
            {taken.includes(name.trim()) ? 'Replace' : 'Add'}
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-2.5" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Name</span>
          <input
            className={INPUT}
            value={name}
            autoFocus
            placeholder="HF_HOME"
            onChange={(e) => {
              setName(e.target.value);
              setProblem(null);
            }}
          />
        </label>
        <Segmented
          label="Value from"
          value={kind}
          options={['value', 'secret'] as const}
          labels={{ value: 'Value', secret: 'Vault secret' }}
          onChange={setKind}
        />
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">
            {kind === 'secret' ? 'Vault secret name or secrets-integration ref' : 'Value'}
          </span>
          <input
            className={INPUT}
            value={value}
            placeholder={kind === 'secret' ? 'HF_TOKEN' : '/srv/models'}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        {kind === 'secret' ? (
          <p className="text-[12px] text-tx3">
            Delivered with the run’s secrets, only to runs of projects the secret is scoped to (Settings → Secrets). A
            ref such as vault-main:kv/ci/hf#token is read from that integration when a run starts.
          </p>
        ) : (
          <p className="text-[12px] text-tx3">Visible to owners and controllers: use a vault secret for tokens.</p>
        )}
        <ScopeFields projects={projects} setProjects={setProjects} modes={modes} setModes={setModes} />
        {problem ? <ErrorLine className="text-[13px] break-words">{problem}</ErrorLine> : null}
        {!problem && error ? <ErrorLine className="text-[13px] break-words">{errorText(error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** Whether the node found the source at its last heartbeat (task VM-226); nothing while unknown. */
function PresencePill({ node, source }: { node: Node; source: string }) {
  const p = nodeMountPresence(node.last_heartbeat, source);
  if (p.state === 'unknown') return null;
  return p.state === 'present' ? (
    <Pill tone="green">present</Pill>
  ) : (
    <span title={p.problem ?? undefined}>
      <Pill tone="red">missing</Pill>
    </span>
  );
}
