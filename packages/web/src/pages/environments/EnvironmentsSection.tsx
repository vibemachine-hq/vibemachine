/**
 * Project › Automations › Environments (SPEC §17.12, task 405; backend task 160): `EnvironmentCard`s — name, state of
 * the last deployment, approval gate, Deploy / Request deploy, node target (VM-301), URL, command, health checks (VM-334),
 * last deploy, Edit / Remove — and the
 * project's deployments with links to their job log. A gated deploy waits for the owner's approval in the inbox.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Deployment,
  DeploymentSource,
  DeploySource,
  Environment,
  Node,
  NodeHealthCheck,
  Project,
  Repo,
} from '@vibem/shared';
import { runsMayDeploy } from '@vibem/shared';
import { ExternalLink, Pencil, Plus, RotateCcw, Rocket, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill, StatusPill, type Tone } from '../../ui/kit.js';
import { ROW, RowLink, rowProps } from '../../ui/rowlink.js';
import { AREA, Button, Dialog, INPUT } from '../controls.js';
import { reposKey } from '../repos/ReposPage.js';

export const envKey = (projectId: string) => ['projects', projectId, 'environments'] as const;
export const deploymentsKey = (projectId: string) => ['projects', projectId, 'deployments'] as const;

const HTTP_URL = /^https?:\/\/\S+$/;

const ACTIVE: ReadonlySet<string> = new Set(['pending_approval', 'queued', 'running']);

/**
 * Why a new deploy of `env` is not possible now, or null: a deploy waiting for approval says so (VM-620: it read 'in
 * progress'), a queued or running one is in progress.
 */
export function busyReason(
  env: Pick<Environment, 'name'>,
  last: Pick<Deployment, 'status'> | undefined,
): string | null {
  if (!last || !ACTIVE.has(last.status)) return null;
  return last.status === 'pending_approval'
    ? `A deploy of ${env.name} waits for your approval in the inbox.`
    : `A deployment of ${env.name} is in progress; deploy when it ends.`;
}

/** What the last deployment says about an environment (the card's state pill). */
/** The card's Runs row (VM-765): `may deploy` / `may not deploy`, with `(default)` when the gate decides. */
export function runsDeployText(env: Pick<Environment, 'gate' | 'runs_may_deploy'>): string {
  const may = runsMayDeploy(env);
  const text = may ? (env.gate === 'approval' ? 'may deploy, with your approval' : 'may deploy') : 'may not deploy';
  return env.runs_may_deploy === null || env.runs_may_deploy === undefined ? `${text} (default)` : text;
}

export function envState(last: Pick<Deployment, 'status'> | undefined): { label: string; tone: Tone } {
  switch (last?.status) {
    case undefined:
      return { label: 'never deployed', tone: 'tx3' };
    case 'succeeded':
      return { label: 'healthy', tone: 'green' };
    case 'failed':
      return { label: 'failing', tone: 'red' };
    case 'rejected':
      return { label: 'deploy rejected', tone: 'tx3' };
    case 'pending_approval':
      return { label: 'waits for approval', tone: 'yellow' };
    default:
      return { label: 'deploying', tone: 'blue' };
  }
}

/**
 * A deployment's status pill: a pending approval reads like the card header ('waits for approval', yellow: it waits
 * for the owner) instead of the generic gray status pill (VM-426).
 */
function DeployStatus({ status }: { status: Deployment['status'] }) {
  return status === 'pending_approval' ? <Pill tone="yellow">waits for approval</Pill> : <StatusPill status={status} />;
}

/** `workspace@1a2b3c4` per repo. */
/** The health of a save (VM-258): the form's URL (keeping its other settings) plus the node checks (VM-334). */
export function healthBody(
  url: string,
  current: Environment['health'],
  checks: NodeHealthCheck[] = current?.checks ?? [],
): Environment['health'] {
  if (!url && !checks.length) return null;
  const same = current?.url === url ? current : null;
  return {
    ...(url ? { url, ...(same?.expect_status ? { expect_status: same.expect_status } : {}) } : {}),
    ...(same?.timeout_seconds ? { timeout_seconds: same.timeout_seconds } : {}),
    ...(checks.length ? { checks } : {}),
  };
}

/** One line per health check result, for a tooltip (VM-258). */
export function healthTitle(results: Deployment['health']): string {
  return results
    .map(
      (h) =>
        `${h.ok ? '✓' : '✗'} ${h.by === 'node' ? 'node' : 'master'} ${h.kind} ${h.target}: ${h.detail} (${h.duration_ms} ms)`,
    )
    .join('\n');
}

/** One check as a form line (VM-334): a URL = the node GETs it, anything else = a command in the deploy container. */
export function checkLine(c: NodeHealthCheck): string {
  return c.kind === 'http' ? c.url : c.command;
}

/** The form lines of an environment's node checks. */
export function checksText(checks: readonly NodeHealthCheck[] | undefined): string {
  return (checks ?? []).map(checkLine).join('\n');
}

/**
 * The form's node check lines, or the first problem: an `http(s)://` line is an http check, any other line a command.
 * A line equal to an existing check keeps that check's `expect_status` / `timeout_seconds` (set by CLI/API).
 */
export function parseChecks(
  text: string,
  current: readonly NodeHealthCheck[] | undefined,
): { checks: NodeHealthCheck[] } | { error: string } {
  const checks: NodeHealthCheck[] = [];
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;
    const kept = current?.find((c) => checkLine(c) === line);
    if (kept) {
      checks.push(kept);
    } else if (/^https?:\/\//i.test(line)) {
      if (!HTTP_URL.test(line) || line.length > 2000) {
        return { error: `Node checks, line ${i + 1}: a URL without spaces, at most 2000 characters` };
      }
      checks.push({ kind: 'http', url: line });
    } else {
      if (line.length > 4000) return { error: `Node checks, line ${i + 1}: at most 4000 characters` };
      checks.push({ kind: 'command', command: line });
    }
  }
  return checks.length > 10 ? { error: 'Node checks: at most 10' } : { checks };
}

/** `NAME=value` lines of an environment's variables (VM-259). */
export function varsText(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

/** The form's variable lines, or the first problem (names as the API takes them). */
export function parseVars(text: string): { vars: Record<string, string> } | { error: string } {
  const vars: Record<string, string> = {};
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    const name = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) return { error: `Variables, line ${i + 1}: expected NAME=value` };
    if (/^(VIBEM_|GIT_|DOCKER_)/.test(name)) {
      return { error: `Variables, line ${i + 1}: ${name} is reserved (VIBEM_*, GIT_*, DOCKER_*)` };
    }
    vars[name] = line.slice(eq + 1);
  }
  return Object.keys(vars).length > 100 ? { error: 'Variables: at most 100' } : { vars };
}

export function commitsLine(commits: Deployment['commits']): string {
  return Object.entries(commits)
    .map(([repo, sha]) => `${repo}@${sha.slice(0, 7)}`)
    .join(' ');
}

/**
 * What a deployment deployed, in words (VM-316; the CLI's `sourceLabel`): `heads`, `branch <name>`, `tag <name>`,
 * `commits <repo>@<sha> …`, `redeploy of <id>`, `rollback to <id>`, `external <artifact>`.
 */
export function sourceLabel(source: DeploymentSource | null | undefined, rollbackOf?: string | null): string {
  if (!source) return 'heads';
  if ('external' in source) return source.external.artifact ? `external ${source.external.artifact}` : 'external';
  if ('branch' in source) return `branch ${source.branch}`;
  if ('tag' in source) return `tag ${source.tag}`;
  if ('commit' in source) return `commits ${commitsLine(source.commit)}`;
  return `${rollbackOf ? 'rollback to' : 'redeploy of'} ${shortId(source.deployment)}`;
}

/** The tail of a ULID (its random part tells deployments apart; the head is the time). */
export const shortId = (id: string) => `…${id.slice(-6)}`;

export type SourceKind = 'heads' | 'branch' | 'tag' | 'commit' | 'deployment';

const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
const SHA = /^[0-9a-f]{7,64}$/;

/** The deploy dialog's choice as the API's `source` (absent = merge branch heads), or the first problem in words. */
export function deploySource(f: {
  kind: SourceKind;
  ref: string;
  commits: Record<string, string>;
  deployment: string;
}): { source?: DeploySource } | { error: string } {
  switch (f.kind) {
    case 'heads':
      return {};
    case 'branch':
    case 'tag': {
      const ref = f.ref.trim();
      const what = f.kind === 'branch' ? 'Branch' : 'Tag';
      if (!ref) return { error: `${what}: name one.` };
      if (!REF.test(ref) || ref.includes('..') || ref.endsWith('.lock') || ref.endsWith('/') || ref.endsWith('.')) {
        return { error: `${what}: not a valid ${f.kind} name.` };
      }
      return { source: f.kind === 'branch' ? { branch: ref } : { tag: ref } };
    }
    case 'commit': {
      const commit: Record<string, string> = {};
      for (const [repo, raw] of Object.entries(f.commits)) {
        const sha = raw.trim().toLowerCase();
        if (!sha) continue;
        if (!SHA.test(sha)) return { error: `${repo}: expected a commit id (7–64 hex digits).` };
        commit[repo] = sha;
      }
      if (!Object.keys(commit).length) return { error: 'Commits: give a commit for at least one repo.' };
      return { source: { commit } };
    }
    case 'deployment':
      return f.deployment ? { source: { deployment: f.deployment } } : { error: 'Choose an earlier deployment.' };
  }
}

/** Deployments a redeploy can take its commits from: finished ones that checked out (recorded commits). */
export function redeployable(d: Pick<Deployment, 'status' | 'commits'>): boolean {
  return (d.status === 'succeeded' || d.status === 'failed') && Object.keys(d.commits).length > 0;
}

function useEnvironments(project: Project) {
  const qc = useQueryClient();
  const envs = useQuery({
    queryKey: envKey(project.id),
    queryFn: async () =>
      (await api.ops.listEnvironments({ params: { id: project.id }, query: { limit: 100 } as never }))
        .items as Environment[],
  });
  const deployments = useQuery({
    queryKey: deploymentsKey(project.id),
    queryFn: async () =>
      (await api.ops.listDeployments({ params: { id: project.id }, query: { limit: 50 } as never }))
        .items as Deployment[],
    // A running deployment finishes on its own; events refresh it too.
    refetchInterval: (q) => ((q.state.data ?? []).some((d) => ACTIVE.has(d.status)) ? 5000 : false),
  });
  useEventListener((e) => {
    if (e.project_id && e.project_id !== project.id) return;
    if (e.type.startsWith('environment.') || e.type.startsWith('deployment.') || e.type.startsWith('job.')) {
      void qc.invalidateQueries({ queryKey: envKey(project.id) });
      void qc.invalidateQueries({ queryKey: deploymentsKey(project.id) });
    }
  });
  return { envs, deployments };
}

export function EnvironmentsSection({ project }: { project: Project }) {
  const { envs, deployments } = useEnvironments(project);
  const [editing, setEditing] = useState<Environment | 'new' | null>(null);
  // The deploy dialog (VM-316): an environment, optionally preselecting an earlier deployment to redeploy.
  const [deploying, setDeploying] = useState<{ env: Environment; from?: Deployment } | null>(null);
  const list = deployments.data ?? [];
  const lastOf = (env: Environment) => list.find((d) => d.environment_id === env.id);
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Environments">
      <div className="flex items-center gap-2">
        <h2 className="text-[15px] font-semibold">Environments</h2>
        <span className="ml-auto" />
        <Button onClick={() => setEditing('new')} label="Add environment">
          <Plus size={14} aria-hidden="true" />
          <span>Environment</span>
        </Button>
      </div>
      {envs.error ? (
        <Note tone="red">{errorMessage(envs.error)}</Note>
      ) : envs.isPending ? (
        <Note>Loading…</Note>
      ) : (envs.data ?? []).length === 0 ? (
        <Card>
          <p className="px-4 py-5 text-[13px] text-tx2">
            No environments yet. An environment is a deploy target — a command that deploys a fresh checkout of the
            project (for example{' '}
            <span className="font-mono whitespace-nowrap text-tx">docker compose up -d --build</span>), its URL and an
            optional health check.
          </p>
        </Card>
      ) : (
        <div className="grid min-w-0 grid-cols-2 gap-3 max-lg:grid-cols-1">
          {(envs.data ?? []).map((env) => (
            <EnvironmentCard
              key={env.id}
              project={project}
              env={env}
              last={lastOf(env)}
              onEdit={() => setEditing(env)}
              onDeploy={() => setDeploying({ env })}
            />
          ))}
        </div>
      )}
      <p className="text-[12px] text-tx3">
        Deploys are actions (an automation, a controller or the Deploy button), never free-form prompt text. Gated
        environments ask for your approval in the inbox first.
      </p>
      <DeploymentsTable
        deployments={list}
        loading={deployments.isPending}
        onRedeploy={(d) => {
          const env = (envs.data ?? []).find((e) => e.id === d.environment_id);
          if (env) setDeploying({ env, from: d });
        }}
      />
      {deploying ? (
        <DeployDialog
          project={project}
          env={deploying.env}
          from={deploying.from}
          deployments={list.filter((d) => d.environment_id === deploying.env.id)}
          busy={busyReason(deploying.env, lastOf(deploying.env))}
          onClose={() => setDeploying(null)}
        />
      ) : null}
      {editing ? (
        <EnvironmentDialog
          project={project}
          env={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  );
}

function EnvironmentCard({
  project,
  env,
  last,
  onEdit,
  onDeploy,
}: {
  project: Project;
  env: Environment;
  last: Deployment | undefined;
  onEdit: () => void;
  onDeploy: () => void;
}) {
  const qc = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const remove = useMutation({
    mutationFn: () => api.ops.deleteEnvironment({ params: { id: env.id } }),
    onSuccess: () => {
      setRemoving(false);
      void qc.invalidateQueries({ queryKey: envKey(project.id) });
      void qc.invalidateQueries({ queryKey: deploymentsKey(project.id) });
    },
  });
  const state = envState(last);
  const busy = busyReason(env, last);
  const gated = env.gate === 'approval';
  const rows: { k: string; v: React.ReactNode }[] = [
    {
      k: 'URL',
      v: env.url ? (
        <a
          href={env.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-w-0 items-center gap-1 text-blue hover:underline"
          title={env.url}
        >
          <span className="truncate">{env.url}</span>
          <ExternalLink size={12} aria-hidden="true" className="shrink-0" />
        </a>
      ) : (
        <span className="text-tx3">—</span>
      ),
    },
    {
      k: 'Command',
      v: (
        // Wrapped, never cut (VM-426): the owner reads the command before approving a deploy, also on phones.
        <span className="block font-mono break-words whitespace-pre-wrap text-tx [overflow-wrap:anywhere]">
          {env.deploy.command}
        </span>
      ),
    },
    {
      // In the body, not the header: a gated card keeps its buttons on the header row at 1280 (task 436).
      k: 'Runs on',
      v: env.deploy.target ? (
        <span
          className="inline-flex max-w-full min-w-0"
          title={`Only on a node that declares the deploy target ${env.deploy.target} in deploy-targets.json`}
        >
          <Pill tone="teal" mono>{`target ${env.deploy.target}`}</Pill>
        </span>
      ) : (
        <span className="text-tx3">any node, no Docker</span>
      ),
    },
    {
      // The master's URL check and the deploying node's checks (VM-258/VM-334).
      k: 'Health',
      v: env.health ? (
        <span className="flex min-w-0 flex-col">
          {env.health.url ? (
            <span className="break-words text-tx [overflow-wrap:anywhere]" title={`The master GETs ${env.health.url}`}>
              {`${env.health.url} → ${env.health.expect_status ?? 200}`}
            </span>
          ) : null}
          {(env.health.checks ?? []).map((c, i) => (
            <span
              key={i}
              className="font-mono break-words whitespace-pre-wrap text-tx2 [overflow-wrap:anywhere]"
              title={c.kind === 'http' ? `The node GETs ${c.url}` : `The node runs: ${c.command}`}
            >
              {c.kind === 'http' ? `node GET ${c.url}` : `node $ ${c.command}`}
            </span>
          ))}
        </span>
      ) : (
        <span className="text-tx3">none</span>
      ),
    },
    {
      // VM-260/VM-765: runs of the project may deploy it themselves (`vibem deploy --wait`); null = the gate's default.
      k: 'Runs',
      v: (
        <span
          className={runsMayDeploy(env) ? 'text-tx' : 'text-tx3'}
          title="Whether the project's runs may deploy this environment themselves (vibem deploy --wait)"
        >
          {runsDeployText(env)}
        </span>
      ),
    },
    {
      k: 'Last deploy',
      v: last ? (
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <DeployStatus status={last.status} />
          <SourceText d={last} />
          <span className="truncate font-mono text-tx2">{commitsLine(last.commits) || '—'}</span>
          <span className="text-tx3" title={fullTime(last.created_at)}>
            {ago(last.created_at)}
          </span>
        </span>
      ) : (
        <span className="text-tx3">never</span>
      ),
    },
  ];
  return (
    <Card className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-bd px-4 py-2.5">
        <span className="min-w-0 truncate font-mono text-[14px] font-semibold" title={env.name}>
          {env.name}
        </span>
        <Pill tone={state.tone}>{state.label}</Pill>
        {/* Short pill so a gated card keeps its buttons on the header row at 1280 (task 436). */}
        {gated ? (
          <span title="Every deploy asks for your approval in the inbox first">
            <Pill tone="yellow">gated</Pill>
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 gap-1.5">
          {/* Secondary like the add actions (VM-426, DESIGN §4 Button: one primary per view, none on a list). */}
          <Button disabled={busy !== null} onClick={onDeploy} title={busy ?? undefined}>
            <Rocket size={13} aria-hidden="true" />
            {gated ? 'Request deploy' : 'Deploy'}
          </Button>
          <Button onClick={onEdit} label={`Edit ${env.name}`} square>
            <Pencil size={13} aria-hidden="true" />
          </Button>
          <Button onClick={() => setRemoving(true)} label={`Remove ${env.name}`} square>
            <Trash2 size={13} aria-hidden="true" />
          </Button>
        </span>
      </div>
      <dl className="flex flex-col gap-1.5 px-4 py-3 text-[13px]">
        {rows.map((r) => (
          <div
            key={r.k}
            className="grid grid-cols-[96px_minmax(0,1fr)] items-baseline gap-2 max-md:grid-cols-1 max-md:gap-0"
          >
            <dt className="text-[12px] text-tx3">{r.k}</dt>
            <dd className="min-w-0">{r.v}</dd>
          </div>
        ))}
      </dl>
      {last?.status === 'pending_approval' && last.inbox_item_id ? (
        <p className="border-t border-bd px-4 py-2 text-[12px] text-tx2">
          The deploy waits for your approval —{' '}
          <Link className="text-blue hover:underline" to={`/inbox?item=${last.inbox_item_id}`}>
            open it in the inbox
          </Link>
          .
        </p>
      ) : last?.status === 'failed' && last.error ? (
        <p className="border-t border-bd px-4 py-2 text-[12px] break-words text-red">{last.error}</p>
      ) : null}
      {removing ? (
        <Dialog
          title={`Remove ${env.name}?`}
          onClose={() => setRemoving(false)}
          actions={
            <>
              <Button onClick={() => setRemoving(false)}>Keep</Button>
              <Button kind="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                Remove
              </Button>
            </>
          }
        >
          The environment and its deployment history are removed. What is deployed keeps running.
          {remove.error ? <p className="mt-2 text-red">{errorMessage(remove.error)}</p> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}

/** A deployment's source (VM-316), truncated with the whole label as its tooltip (long branch names). */
function SourceText({ d }: { d: Pick<Deployment, 'source' | 'rollback_of'> }) {
  const label = sourceLabel(d.source, d.rollback_of);
  return (
    <span
      className={`max-w-full min-w-0 truncate font-mono ${d.source ? 'text-tx' : 'text-tx3'}`}
      title={`Source: ${label}`}
      aria-label={`Source: ${label}`}
    >
      {label}
    </span>
  );
}

function DeploymentsTable({
  deployments,
  loading,
  onRedeploy,
}: {
  deployments: readonly Deployment[];
  loading: boolean;
  onRedeploy: (d: Deployment) => void;
}) {
  return (
    <Card className="min-w-0">
      <CardHeader title="Deployments" />
      {loading ? (
        <Note>Loading…</Note>
      ) : deployments.length === 0 ? (
        <p className="px-4 py-4 text-[13px] text-tx3">No deployments yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-bd">
          {deployments.map((d) => (
            <li
              key={d.id}
              {...(d.job_id || d.inbox_item_id ? rowProps() : {})}
              className={`${d.job_id || d.inbox_item_id ? ROW : ''} grid grid-cols-[minmax(80px,120px)_110px_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 text-[13px] max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-1`}
            >
              <span className="font-mono font-semibold">{d.environment}</span>
              <span>
                <DeployStatus status={d.status} />
              </span>
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[12px] text-tx2 max-md:col-span-2">
                {d.health?.length ? (
                  <span
                    className={d.health.every((h) => h.ok) ? 'text-green' : 'text-red'}
                    title={healthTitle(d.health)}
                  >{`health ${d.health.filter((h) => h.ok).length}/${d.health.length} ·`}</span>
                ) : null}
                {/* The source (VM-316) first: what was asked for; then the commits it resolved to. */}
                <SourceText d={d} />
                <span className="text-tx3">·</span>
                <span className="min-w-0 truncate font-mono">{commitsLine(d.commits) || '—'}</span>
                <span className="text-tx3">{`· by ${d.triggered_by} ·`}</span>
                <span className="text-tx3" title={fullTime(d.created_at)}>
                  {ago(d.created_at)}
                </span>
              </span>
              <span className="flex items-center gap-3 text-[12px] max-md:col-start-2 max-md:row-start-1 max-md:justify-self-end">
                {redeployable(d) ? (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-blue hover:underline max-md:min-h-11"
                    onClick={() => onRedeploy(d)}
                    aria-label={`Redeploy ${d.environment} ${shortId(d.id)}`}
                    title="Deploy exactly these commits again"
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    Redeploy
                  </button>
                ) : null}
                {d.job_id ? (
                  <RowLink className="text-blue hover:underline" to={`/activity/jobs?job=${d.job_id}`}>
                    Job log
                  </RowLink>
                ) : d.inbox_item_id ? (
                  <RowLink className="text-blue hover:underline" to={`/inbox?item=${d.inbox_item_id}`}>
                    Approval
                  </RowLink>
                ) : null}
              </span>
              {d.status === 'failed' && d.error ? (
                // The reason of a failed deployment (task 436), under its row.
                <span className="col-span-4 min-w-0 text-[12px] break-words text-red max-md:col-span-2" title={d.error}>
                  {d.error.length > 300 ? `${d.error.slice(0, 300)}…` : d.error}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const SOURCE_KINDS: { kind: SourceKind; label: string; hint: string }[] = [
  { kind: 'heads', label: 'Merge branch heads', hint: 'Every repo at the head of its merge branch.' },
  { kind: 'branch', label: 'Branch', hint: 'Repos that have the branch check it out; the others their merge branch.' },
  { kind: 'tag', label: 'Tag', hint: 'Repos that have the tag check it out; the others their merge branch.' },
  { kind: 'commit', label: 'Commits', hint: 'The named repos at these commits; the others at their merge branch.' },
  { kind: 'deployment', label: 'Earlier deployment', hint: 'Exactly the commits an earlier deployment recorded.' },
];

/**
 * Deploy an environment from a chosen source (VM-316; API `DeploySource`, VM-255): the merge branch heads by default, a
 * branch, a tag, commits per repo or an earlier deployment of this environment (a row's Redeploy preselects it).
 */
function DeployDialog({
  project,
  env,
  from,
  deployments,
  busy,
  onClose,
}: {
  project: Project;
  env: Environment;
  from?: Deployment;
  deployments: readonly Deployment[];
  /** Why a deploy cannot start now ({@link busyReason}), or null. */
  busy: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [kind, setKind] = useState<SourceKind>(from ? 'deployment' : 'heads');
  const [ref, setRef] = useState('');
  const [commits, setCommits] = useState<Record<string, string>>({});
  const earlier = deployments.filter(redeployable);
  const [deployment, setDeployment] = useState(from?.id ?? earlier[0]?.id ?? '');
  const repos = useQuery({
    queryKey: reposKey(project.id),
    queryFn: async () =>
      (await api.ops.listRepos({ params: { id: project.id }, query: { limit: 100 } as never })).items as Repo[],
    enabled: kind === 'commit',
  });
  const parsed = deploySource({ kind, ref, commits, deployment });
  const gated = env.gate === 'approval';
  const deploy = useMutation({
    mutationFn: async () =>
      (await api.ops.deployEnvironment({
        params: { id: env.id },
        body: 'source' in parsed && parsed.source ? { source: parsed.source } : {},
      })) as Deployment,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: deploymentsKey(project.id) });
      onClose();
    },
  });
  // Problems show once the owner typed something (an empty branch field is not an error yet).
  const touched =
    kind === 'branch' || kind === 'tag'
      ? ref.trim() !== ''
      : kind === 'commit'
        ? Object.values(commits).some((c) => c.trim() !== '')
        : true;
  const problem = 'error' in parsed ? parsed.error : null;
  const chosen = earlier.find((d) => d.id === deployment);
  return (
    <Dialog
      title={`${gated ? 'Request deploy of' : 'Deploy'} ${env.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={deploy.isPending || busy !== null || problem !== null}
            onClick={() => deploy.mutate()}
            title={busy ?? undefined}
          >
            <Rocket size={13} aria-hidden="true" />
            {gated ? 'Request deploy' : 'Deploy'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[12px] text-tx2">
        <fieldset className="flex min-w-0 flex-col gap-1.5">
          <legend className="mb-1">Source</legend>
          {SOURCE_KINDS.map((o) => {
            const disabled = o.kind === 'deployment' && earlier.length === 0;
            return (
              <label
                key={o.kind}
                className={`flex items-start gap-2 rounded-md border px-3 py-2 ${
                  kind === o.kind ? 'border-[var(--ac)]' : 'border-bd'
                } ${disabled ? 'opacity-50' : 'cursor-pointer'}`}
              >
                <input
                  type="radio"
                  name={`deploy-source-${env.id}`}
                  className="mt-0.5"
                  checked={kind === o.kind}
                  disabled={disabled}
                  onChange={() => setKind(o.kind)}
                />
                <span className="flex min-w-0 flex-col">
                  <span className="text-[13px] text-tx">
                    {o.label}
                    {o.kind === 'heads' ? <span className="ml-1.5 text-[11px] text-tx3">default</span> : null}
                  </span>
                  <span className="text-tx3">{disabled ? 'No earlier deployment recorded commits.' : o.hint}</span>
                </span>
              </label>
            );
          })}
        </fieldset>
        {kind === 'branch' || kind === 'tag' ? (
          <label className="flex flex-col gap-1">
            {kind === 'branch' ? 'Branch' : 'Tag'}
            <input
              value={ref}
              maxLength={255}
              onChange={(e) => setRef(e.target.value)}
              placeholder={kind === 'branch' ? 'feature/checkout' : 'v1.4.0'}
              className={`${INPUT} font-mono`}
              spellCheck={false}
              autoCapitalize="off"
              autoFocus
            />
          </label>
        ) : kind === 'commit' ? (
          repos.error ? (
            <p className="text-red">{errorMessage(repos.error)}</p>
          ) : repos.isPending ? (
            <p className="text-tx3">Loading repos…</p>
          ) : (repos.data ?? []).length === 0 ? (
            <p className="text-tx3">The project has no repos.</p>
          ) : (
            <div className="flex flex-col gap-2" aria-label="Commit per repo">
              {(repos.data ?? []).map((r) => (
                <label key={r.id} className="flex min-w-0 flex-col gap-1">
                  <span className="truncate" title={`${r.name} (merge branch ${r.merge_to})`}>
                    <span className="font-mono text-tx">{r.name}</span>
                    <span className="text-tx3">{` — empty = ${r.merge_to} head`}</span>
                  </span>
                  <input
                    value={commits[r.name] ?? ''}
                    maxLength={64}
                    onChange={(e) => setCommits((c) => ({ ...c, [r.name]: e.target.value }))}
                    placeholder="commit id"
                    aria-label={`Commit of ${r.name}`}
                    className={`${INPUT} font-mono`}
                    spellCheck={false}
                    autoCapitalize="off"
                  />
                </label>
              ))}
            </div>
          )
        ) : kind === 'deployment' ? (
          <label className="flex flex-col gap-1">
            Deployment
            <select value={deployment} onChange={(e) => setDeployment(e.target.value)} className={`${INPUT} font-mono`}>
              {earlier.map((d) => (
                <option key={d.id} value={d.id}>
                  {`${shortId(d.id)} ${d.status} ${ago(d.created_at)} — ${sourceLabel(d.source, d.rollback_of)}`}
                </option>
              ))}
            </select>
            {chosen ? <span className="font-mono break-words text-tx3">{commitsLine(chosen.commits)}</span> : null}
          </label>
        ) : null}
        {busy ? <p className="text-yellow">{busy}</p> : null}
        {gated ? <p className="text-tx3">Gated: the deploy waits for your approval in the inbox.</p> : null}
        {problem && touched ? (
          <p className="text-yellow">{problem}</p>
        ) : deploy.error ? (
          <p className="text-red">{errorMessage(deploy.error)}</p>
        ) : null}
      </div>
    </Dialog>
  );
}

/** What keeps the environment form from saving, in words (the API's checks, before sending). */
export function formProblem(f: {
  name: string;
  url: string;
  health: string;
  timeout: string;
  target?: string;
}): string | null {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(f.name.trim())) {
    return 'Name: lower-case letters, digits and dashes, starting with a letter (dev, staging, prod).';
  }
  if (f.target?.trim() && !/^[a-z][a-z0-9-]{0,31}$/.test(f.target.trim())) {
    return 'Target: lower-case letters, digits and dashes, starting with a letter, at most 32 characters.';
  }
  if (f.url.trim() && !HTTP_URL.test(f.url.trim())) return 'URL must start with http:// or https://.';
  if (f.health.trim() && !HTTP_URL.test(f.health.trim())) {
    return 'Health check URL must start with http:// or https://.';
  }
  if (f.timeout && (Number(f.timeout) < 1 || Number(f.timeout) > 120)) return 'Timeout: 1–120 minutes.';
  return null;
}

/** Deploy target names the nodes declare (VM-257), sorted and unique: suggestions for the form's Target field. */
export function targetSuggestions(nodes: readonly Pick<Node, 'deploy_targets'>[]): string[] {
  return [...new Set(nodes.flatMap((n) => n.deploy_targets?.names ?? []))].sort();
}

function EnvironmentDialog({
  project,
  env,
  onClose,
}: {
  project: Project;
  env: Environment | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(env?.name ?? '');
  const [command, setCommand] = useState(env?.deploy.command ?? '');
  const [url, setUrl] = useState(env?.url ?? '');
  const [health, setHealth] = useState(env?.health?.url ?? '');
  const [gated, setGated] = useState(env?.gate === 'approval');
  // VM-765: default (the gate decides) | on | off.
  const [runsDeploy, setRunsDeploy] = useState<'default' | 'on' | 'off'>(
    env?.runs_may_deploy === true ? 'on' : env?.runs_may_deploy === false ? 'off' : 'default',
  );
  const [timeout, setTimeoutMin] = useState(String(env?.deploy.timeout_minutes ?? ''));
  const [vars, setVars] = useState(varsText(env?.vars ?? {}));
  const [target, setTarget] = useState(env?.deploy.target ?? '');
  const [checks, setChecks] = useState(checksText(env?.health?.checks));
  // Suggestions from connected nodes' deploy targets (VM-257); a name no node lists yet is allowed.
  const nodes = useQuery({
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    staleTime: 30_000,
  });
  const suggestions = targetSuggestions(nodes.data ?? []);
  const parsedVars = parseVars(vars);
  const parsedChecks = parseChecks(checks, env?.health?.checks);
  // The environment's vault secrets by name (VM-259): set with `vibem secret set NAME --env <name>`.
  const secrets = useQuery({
    queryKey: ['secrets', 'environment', env?.id ?? 'new'],
    enabled: env !== null,
    queryFn: async () =>
      (await api.ops.listSecrets({ query: { limit: 500 } as never })).items
        .filter((s) => env && s.environment_ids?.includes(env.id))
        .map((s) => s.name),
  });
  const problem =
    formProblem({ name, url, health, timeout, target }) ??
    ('error' in parsedVars ? parsedVars.error : null) ??
    ('error' in parsedChecks ? parsedChecks.error : null);
  const renamed = env !== null && name.trim() !== env.name;
  const save = useMutation({
    mutationFn: async () => {
      const deploy = {
        kind: 'script' as const,
        command: command.trim(),
        ...(timeout.trim() ? { timeout_minutes: Number(timeout) } : {}),
        ...(env?.deploy.memory_mb ? { memory_mb: env.deploy.memory_mb } : {}),
        // Node deploy target (VM-231/VM-301): empty = any node, no Docker.
        ...(target.trim() ? { target: target.trim() } : {}),
      };
      const body = {
        url: url.trim() || null,
        gate: gated ? ('approval' as const) : ('none' as const),
        deploy,
        // Node checks (VM-258/VM-334): one per line.
        health: healthBody(
          health.trim(),
          env?.health ?? null,
          'checks' in parsedChecks ? parsedChecks.checks : env?.health?.checks,
        ),
        vars: 'vars' in parsedVars ? parsedVars.vars : (env?.vars ?? {}),
        runs_may_deploy: runsDeploy === 'default' ? null : runsDeploy === 'on',
      };
      // Renaming (task VM-103): the project's automations and schedules that deploy to it follow the new name.
      return env
        ? api.ops.patchEnvironment(
            { params: { id: env.id }, body: renamed ? { ...body, name: name.trim() } : body },
            { ifVersion: env.version },
          )
        : api.ops.createEnvironment({ params: { id: project.id }, body: { name: name.trim(), ...body } });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: envKey(project.id) });
      onClose();
    },
  });
  return (
    <Dialog
      title={env ? `Edit ${env.name}` : 'New environment'}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={save.isPending || !command.trim() || problem !== null}
            onClick={() => save.mutate()}
          >
            {env ? 'Save' : 'Add environment'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[12px] text-tx2">
        <label className="flex flex-col gap-1">
          Name
          <input
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value.toLowerCase())}
            placeholder="dev, staging, prod"
            className={`${INPUT} font-mono`}
          />
          {renamed ? (
            <span className="text-tx3">
              Automations and schedules that deploy to {env.name} follow the new name; the old name keeps working in the
              CLI.
            </span>
          ) : null}
        </label>
        <label className="flex flex-col gap-1">
          Deploy command
          <textarea
            value={command}
            rows={2}
            maxLength={4000}
            onChange={(e) => setCommand(e.target.value)}
            placeholder="docker compose up -d --build"
            className={`${AREA} font-mono`}
          />
          <span className="text-tx3">Runs in a fresh checkout of the project&apos;s repos on a node.</span>
        </label>
        <label className="flex flex-col gap-1">
          Target
          <input
            value={target}
            maxLength={32}
            onChange={(e) => setTarget(e.target.value.toLowerCase())}
            placeholder="any node, no Docker"
            list={suggestions.length ? 'environment-target-names' : undefined}
            className={`${INPUT} font-mono`}
            spellCheck={false}
            autoCapitalize="off"
          />
          {suggestions.length ? (
            <datalist id="environment-target-names">
              {suggestions.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          ) : null}
          <span className="text-tx3">
            A node deploy target: the deploy runs only on a node that declares it in{' '}
            <span className="font-mono">deploy-targets.json</span> and gets that target&apos;s Docker access. Empty =
            any node, no Docker.
            {suggestions.length ? (
              <>
                {' '}
                Declared on connected nodes: <span className="font-mono break-words">{suggestions.join(', ')}</span>.
              </>
            ) : null}
          </span>
        </label>
        <label className="flex flex-col gap-1">
          URL
          <input
            value={url}
            maxLength={2000}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://…"
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1">
          Health check URL
          <input
            value={health}
            maxLength={2000}
            onChange={(e) => setHealth(e.target.value)}
            placeholder="optional — must answer 200 after the deploy"
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1">
          Node checks
          <textarea
            value={checks}
            rows={2}
            onChange={(e) => setChecks(e.target.value)}
            placeholder={'optional, one per line: http://127.0.0.1:8080/health or a command'}
            className={`${AREA} font-mono`}
            spellCheck={false}
            autoCapitalize="off"
          />
          <span className="text-tx3">
            Run by the deploying node after the deploy command: a URL must answer 200 from the node, a command runs in a
            container like the deploy&apos;s and must exit 0.
          </span>
        </label>
        <div className="grid grid-cols-2 items-end gap-3 max-md:grid-cols-1">
          <label className="flex flex-col gap-1">
            Timeout (minutes)
            <input
              value={timeout}
              inputMode="numeric"
              onChange={(e) => setTimeoutMin(e.target.value.replace(/\D/g, ''))}
              placeholder="15"
              className={INPUT}
            />
          </label>
          <label className="flex h-10 items-center gap-2 text-[13px] text-tx">
            <input
              type="checkbox"
              checked={gated}
              onChange={(e) => setGated(e.target.checked)}
              className="size-4 accent-[var(--ac)]"
            />
            Ask for approval before each deploy
          </label>
        </div>
        <label className="flex flex-col gap-1">
          Runs may deploy it
          <select
            value={runsDeploy}
            onChange={(e) => setRunsDeploy(e.target.value as 'default' | 'on' | 'off')}
            className={INPUT}
          >
            <option value="default">{`Default for the gate (${gated ? 'no' : 'yes'})`}</option>
            <option value="on">Yes</option>
            <option value="off">No</option>
          </select>
          <span className="text-tx3">
            Runs deploy with <span className="font-mono">vibem deploy {name.trim() || '<env>'} --wait</span> and check
            the result themselves
            {gated && runsDeploy === 'on' ? '; each deploy still waits for your approval.' : '.'} A run’s deploy gets
            only this environment’s secrets.
          </span>
        </label>
        <label className="flex flex-col gap-1">
          Variables
          <textarea
            value={vars}
            rows={3}
            onChange={(e) => setVars(e.target.value)}
            placeholder={'NAME=value, one per line (not secret)'}
            className={`${AREA} font-mono`}
            spellCheck={false}
          />
          <span className="text-[12px] text-tx3">
            Given to the deploy container. Secrets go to the vault for this environment
            {env ? (
              <>
                {' '}
                (
                <span className="font-mono">
                  vibem secret set NAME --env {env.name} -p {project.slug}
                </span>
                )
              </>
            ) : null}
            {env?.gate === 'approval' || gated
              ? ': a gated environment gets only its own secrets, not the project’s.'
              : '; this one also gets the project’s.'}
          </span>
          {secrets.data?.length ? (
            <span className="text-[12px] text-tx2" aria-label="Environment secrets">
              Secrets: <span className="font-mono break-words">{secrets.data.join(', ')}</span>
            </span>
          ) : null}
        </label>
        {problem && (name || url || health || timeout || vars || target || checks) ? (
          <p className="text-yellow">{problem}</p>
        ) : save.error ? (
          <p className="text-red">{errorMessage(save.error)}</p>
        ) : null}
      </div>
    </Dialog>
  );
}
