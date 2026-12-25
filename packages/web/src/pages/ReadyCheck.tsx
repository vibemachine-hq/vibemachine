/**
 * Ready check (VM-1750, onboarding v2): the last screen of the setup wizard and the last step of the dashboard
 * checklist. It names what the first run still needs — a signed-in AI account, a ready node with its container
 * runtime, a working git provider, the first project and task, and whether a start would be placed now (the start's own
 * dry run, `POST /projects/:id/runs/preview`) — each with a fix action, notes the tools installing in the background,
 * and starts the first run at once (`POST /projects/:id/runs` with the task: not on the next scheduler pass).
 */
import { nodesFix, plainRefusal, reasonWords, refusalText } from '../ui/runRefusal.js';
import { plainTerm, useKitMode } from '../ui/simple.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Account,
  DoctorReport,
  DoctorState,
  Node,
  Run,
  RunPreview,
  RunPreviewRefused,
  UiMode,
} from '@vibem/shared';
import { nodeDockerState } from '@vibem/shared';
import { Check, CircleDashed, Play, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { AddAccountDialog } from './AccountAdd.js';
import { loginConfirmed } from './AccountLogins.js';
import { Button } from './controls.js';
import { FinishLoginDialog } from './FirstRunChecklist.js';
import { useNodeList } from './NodesPage.js';

export type ReadyKey = 'account' | 'node' | 'git' | 'tools' | 'project' | 'task' | 'start';

/** What a check's fix button does. */
export type ReadyFix =
  | { kind: 'account' }
  | { kind: 'login'; account: Account }
  | { kind: 'step'; step: 'account' | 'project' | 'task'; label: string }
  | { kind: 'link'; href: string; label: string }
  | { kind: 'recheck' };

export interface ReadyItem {
  key: ReadyKey;
  label: string;
  /** ok; missing = the first run cannot start for it; pending = not known yet or still going on. */
  state: 'ok' | 'missing' | 'pending';
  detail: string;
  fix: ReadyFix | null;
}

export interface ReadyInput {
  /** undefined = still loading. */
  accounts: readonly Account[] | undefined;
  nodes: readonly Node[] | undefined;
  /** The last self-test report (null before the first; undefined = loading). */
  doctor: DoctorReport | null | undefined;
  project: { name: string } | null;
  task: { key: string; title: string } | null;
  /** The start's dry run (undefined = not asked yet: no task, or loading). */
  preview: RunPreview | RunPreviewRefused | undefined;
}

/**
 * How a ready node can run the first task: in containers, on the host runtime (it has no Docker, or the start's dry run
 * placed a host run there; VM-2705), or not at all while its Docker is down.
 */
function nodeRuns(n: Node, preview: ReadyInput['preview']): 'container' | 'host' | null {
  if (n.status !== 'ready') return null;
  const docker = nodeDockerState(n);
  if (docker === 'host_only') return 'host';
  if (docker !== 'down') return 'container';
  return preview && 'node' in preview && preview.runtime === 'host' && preview.node.id === n.id ? 'host' : null;
}

/** The ready check's items, in order (VM-1750); `mode`: simple mode says machine and Build (VM-3031). */
export function readyChecks(i: ReadyInput, mode: UiMode = 'expert'): ReadyItem[] {
  const word = plainTerm('node', mode);
  const nodeLabel = mode === 'simple' ? 'Machine ready' : 'Node ready';
  const status = (n: Node) => (mode === 'simple' && n.status === 'unreachable' ? 'offline' : n.status);
  const items: ReadyItem[] = [];
  const confirmed = (i.accounts ?? []).filter(loginConfirmed);
  const pending = (i.accounts ?? []).find((a) => !loginConfirmed(a));
  items.push(
    i.accounts === undefined
      ? { key: 'account', label: 'AI account signed in', state: 'pending', detail: 'Checking…', fix: null }
      : confirmed.length
        ? {
            key: 'account',
            label: 'AI account signed in',
            state: 'ok',
            detail: confirmed.map((a) => `${a.name} (${a.provider})`).join(', '),
            fix: null,
          }
        : pending
          ? {
              key: 'account',
              label: 'AI account signed in',
              state: 'missing',
              detail: `The login of ${pending.name} is not finished.`,
              fix: { kind: 'login', account: pending },
            }
          : {
              key: 'account',
              label: 'AI account signed in',
              state: 'missing',
              detail: 'No AI account yet: runs need a Claude or Codex sign-in or an API key.',
              fix: { kind: 'account' },
            },
  );
  const nodes = i.nodes ?? [];
  const inContainers = nodes.filter((n) => nodeRuns(n, i.preview) === 'container').map((n) => n.name);
  const onHost = nodes.filter((n) => nodeRuns(n, i.preview) === 'host').map((n) => n.name);
  const dockerDown = nodes.find((n) => n.status === 'ready' && nodeDockerState(n) === 'down');
  items.push(
    i.nodes === undefined
      ? { key: 'node', label: nodeLabel, state: 'pending', detail: 'Checking…', fix: null }
      : inContainers.length || onHost.length
        ? {
            key: 'node',
            label: nodeLabel,
            state: 'ok',
            detail: [
              inContainers.length ? `${inContainers.join(', ')}: ready, container runtime running` : null,
              onHost.length ? `${onHost.join(', ')}: ready, runs use the host runtime` : null,
            ]
              .filter(Boolean)
              .join('; '),
            fix: null,
          }
        : {
            key: 'node',
            label: nodeLabel,
            state: 'missing',
            detail: dockerDown
              ? `Docker on ${dockerDown.name} is not running: runs cannot start there.`
              : nodes.length
                ? `No ${word} is ready (${nodes.map((n) => `${n.name}: ${status(n)}`).join(', ')}).`
                : `No ${word} has joined yet: a ${word} runs the agents.`,
            fix: { kind: 'link', ...nodesFix(mode) },
          },
  );
  const gitFailed = (i.doctor?.checks ?? []).filter((c) => c.id.startsWith('git.') && c.status === 'fail');
  items.push(
    i.doctor === undefined
      ? { key: 'git', label: 'Git working', state: 'pending', detail: 'Checking…', fix: null }
      : i.doctor === null
        ? {
            key: 'git',
            label: 'Git working',
            state: 'pending',
            detail: 'The self-test has not run yet.',
            fix: { kind: 'recheck' },
          }
        : gitFailed.length
          ? {
              key: 'git',
              label: 'Git working',
              state: 'missing',
              detail: gitFailed.map((c) => `${c.title}: ${c.detail}`).join('; '),
              fix: { kind: 'link', href: '/settings?section=diagnostics', label: 'Open Diagnostics' },
            }
          : { key: 'git', label: 'Git working', state: 'ok', detail: 'The git provider answers.', fix: null },
  );
  // Tools never block: the recommended ones install in the background, anything else on first use.
  const toolWarn = (i.doctor?.checks ?? []).find((c) => c.id === 'node.tools' && c.status !== 'ok');
  const toolOk = (i.doctor?.checks ?? []).some((c) => c.id === 'node.tools' && c.status === 'ok');
  items.push(
    toolWarn
      ? {
          key: 'tools',
          label: 'Tools',
          state: 'pending',
          detail: `${reasonWords(toolWarn.detail, mode)} Runs install a missing tool on first use.`,
          fix: { kind: 'link', ...nodesFix(mode) },
        }
      : toolOk
        ? { key: 'tools', label: 'Tools', state: 'ok', detail: 'The recommended tools are installed.', fix: null }
        : {
            key: 'tools',
            label: 'Tools',
            state: 'pending',
            detail: 'The recommended tools install in the background; runs install anything else on first use.',
            fix: null,
          },
  );
  items.push(
    i.project
      ? { key: 'project', label: 'First project', state: 'ok', detail: i.project.name, fix: null }
      : {
          key: 'project',
          label: 'First project',
          state: 'missing',
          detail: 'No project yet.',
          fix: { kind: 'step', step: 'project', label: 'Create a project' },
        },
  );
  items.push(
    i.task
      ? { key: 'task', label: 'First task', state: 'ok', detail: `${i.task.key} ${i.task.title}`, fix: null }
      : {
          key: 'task',
          label: 'First task',
          state: 'missing',
          detail: i.project ? 'No ready task yet.' : 'Comes after the project.',
          fix: i.project ? { kind: 'step', step: 'task', label: 'Add a task' } : null,
        },
  );
  if (i.task) {
    const p = i.preview;
    items.push(
      p === undefined
        ? { key: 'start', label: 'Run can start', state: 'pending', detail: 'Checking…', fix: null }
        : 'refused' in p
          ? refusedStart(p.refused.message, mode)
          : {
              key: 'start',
              label: 'Run can start',
              state: 'ok',
              detail: `${plainTerm(p.mode, mode)} run on ${p.node.name} with ${p.provider} ${p.model}${p.account ? ` (${p.account.name})` : ''}`,
              fix: null,
            },
    );
  }
  return items;
}

/**
 * The start check of a refused dry run (VM-1850): the refusal in plain words with the page that fixes it, else the
 * message as it came with Check again.
 */
function refusedStart(message: string, mode: UiMode): ReadyItem {
  const plain = plainRefusal(message, mode);
  return {
    key: 'start',
    label: 'Run can start',
    state: 'missing',
    detail: plain?.text ?? refusalText(message, mode),
    fix: plain?.fix ? { kind: 'link', href: plain.fix.href, label: plain.fix.label } : { kind: 'recheck' },
  };
}

/** Whether "Start the first run" can be pressed: nothing is missing and the start's dry run placed it. */
export function canStart(items: readonly ReadyItem[]): boolean {
  return items.every((i) => i.state !== 'missing') && items.some((i) => i.key === 'start' && i.state === 'ok');
}

/** `3 missing` / `Ready`. */
export function readySummary(items: readonly ReadyItem[]): string {
  const missing = items.filter((i) => i.state === 'missing').length;
  return missing ? `${missing} missing` : canStart(items) ? 'Ready' : 'Checking…';
}

export const DOCTOR_KEY = ['doctor'] as const;

/** The parts of the ready check for a caller that places the start itself (the setup wizard's footer, VM-2805). */
export interface ReadyParts {
  /** The list of checks, a refused start under it. */
  checks: ReactNode;
  /** `3 missing` / `Ready`. */
  summary: ReactNode;
  start: { label: ReactNode; disabled: boolean; run: () => void };
}

/** A refused start shows under the list, which may be below the fold: bring it into view. */
const intoView = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'center' });

/**
 * The ready check with its data: accounts, nodes, the self-test report and the start's dry run for the task. `onStep`
 * goes to a wizard step (absent on the dashboard), `onLink` follows a fix link, `onStarted` gets the started run.
 */
export function ReadyCheck({
  project,
  task,
  onStep,
  onLink,
  onStarted,
  hide = [],
  layout,
}: {
  project: { id: string; slug: string; name: string } | null;
  task: { id: string; key: string; title: string } | null;
  onStep?: ((step: 'account' | 'project' | 'task') => void) | undefined;
  onLink: (href: string) => void;
  onStarted: (run: Run, project: { slug: string }) => void;
  /** Checks shown elsewhere (the dashboard checklist lists account, project and task itself); they still gate Start. */
  hide?: readonly ReadyKey[];
  /** Places the parts; without it Start and the summary stand under the list. */
  layout?: (parts: ReadyParts) => ReactNode;
}) {
  const client = useQueryClient();
  const mode = useKitMode();
  const [dialog, setDialog] = useState<'account' | Account | null>(null);
  const accounts = useQuery({
    queryKey: ['accounts', 'ready-check'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    // A device login finishes on the node: the check turns green once the node reported it.
    refetchInterval: (q) => ((q.state.data ?? []).some((a) => !loginConfirmed(a)) ? 10_000 : false),
  });
  const nodes = useNodeList();
  const doctor = useQuery({
    queryKey: DOCTOR_KEY,
    queryFn: () => api.ops.getDoctor() as Promise<DoctorState>,
    refetchInterval: (q) => (q.state.data?.running ? 3_000 : false),
  });
  const preview = useQuery({
    queryKey: ['runs', 'ready-check', project?.id, task?.id],
    queryFn: () =>
      api.ops.previewRun({ params: { id: project!.id }, body: { task: task!.id } }) as Promise<
        RunPreview | RunPreviewRefused
      >,
    enabled: project !== null && task !== null,
    retry: false,
  });
  const recheck = useMutation({
    mutationFn: () => api.ops.runDoctor({ body: {} }) as Promise<DoctorState>,
    onSuccess: (state) => client.setQueryData(DOCTOR_KEY, state),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['accounts'] });
      void nodes.refetch();
      void preview.refetch();
    },
  });
  const start = useMutation({
    mutationFn: () => api.ops.startRun({ params: { id: project!.id }, body: { task: task!.id } }) as Promise<Run>,
    onSuccess: (run) => {
      void client.invalidateQueries({ queryKey: ['runs'] });
      onStarted(run, project!);
    },
  });
  const items = readyChecks(
    {
      accounts: accounts.data,
      nodes: nodes.isError ? [] : nodes.data,
      doctor: doctor.isError ? null : doctor.data === undefined ? undefined : doctor.data.report,
      project,
      task,
      preview: preview.isError
        ? { refused: { code: 'error', message: errorMessage(preview.error) } }
        : task
          ? preview.data
          : undefined,
    },
    mode,
  );
  const fixButton = (item: ReadyItem) => {
    const f = item.fix;
    if (!f) return null;
    if (f.kind === 'account') return <Button onClick={() => setDialog('account')}>Add account</Button>;
    if (f.kind === 'login') return <Button onClick={() => setDialog(f.account)}>Log in</Button>;
    if (f.kind === 'recheck')
      return (
        <Button disabled={recheck.isPending || doctor.data?.running} onClick={() => recheck.mutate()}>
          {recheck.isPending ? 'Checking…' : 'Check again'}
        </Button>
      );
    if (f.kind === 'step') {
      if (onStep) return <Button onClick={() => onStep(f.step)}>{f.label}</Button>;
      return null;
    }
    return <Button onClick={() => onLink(f.href)}>{f.label}</Button>;
  };
  const startLabel = (
    <>
      <Play size={14} aria-hidden /> {start.isPending ? 'Starting…' : 'Start the first run'}
    </>
  );
  const startDisabled = !canStart(items) || start.isPending;
  const summary = (
    <span className="text-[12px] text-tx3" data-testid="ready-summary">
      {readySummary(items)}
    </span>
  );
  const checks = (
    <div className="flex flex-col gap-3" data-testid="ready-check">
      <ul className="flex flex-col divide-y divide-bd rounded-md border border-bd" aria-label="Ready check">
        {items
          .filter((item) => !hide.includes(item.key))
          .map((item) => (
            <li
              key={item.key}
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5"
              data-state={item.state}
            >
              <span
                aria-hidden="true"
                className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full ${
                  item.state === 'ok'
                    ? 'bg-[color-mix(in_srgb,var(--green)_18%,transparent)] text-green'
                    : item.state === 'missing'
                      ? 'bg-[color-mix(in_srgb,var(--red)_16%,transparent)] text-red'
                      : 'border border-dashed border-bd text-tx3'
                }`}
              >
                {item.state === 'ok' ? (
                  <Check size={13} />
                ) : item.state === 'missing' ? (
                  <X size={13} />
                ) : (
                  <CircleDashed size={13} />
                )}
              </span>
              <span className="flex min-w-0 flex-1 basis-[200px] flex-col">
                <span className={item.state === 'missing' ? 'font-semibold' : ''}>
                  {item.label}
                  <span className="sr-only">{` (${item.state})`}</span>
                </span>
                <span className="text-[12px] break-words text-tx3">{item.detail}</span>
              </span>
              {item.state === 'ok' ? null : fixButton(item)}
            </li>
          ))}
      </ul>
      {layout ? null : (
        <div className="flex flex-wrap items-center gap-3">
          <Button kind="primary" disabled={startDisabled} onClick={() => start.mutate()}>
            {startLabel}
          </Button>
          {summary}
        </div>
      )}
      {start.error ? (
        <p ref={intoView} role="alert" className="text-[13px] text-red">
          {refusalText(errorMessage(start.error), mode)}
        </p>
      ) : null}
      {dialog === 'account' ? (
        <AddAccountDialog
          onClose={() => setDialog(null)}
          onCreated={() => {
            void client.invalidateQueries({ queryKey: ['accounts'] });
            void preview.refetch();
          }}
        />
      ) : dialog ? (
        <FinishLoginDialog
          account={dialog}
          onClose={() => {
            setDialog(null);
            void client.invalidateQueries({ queryKey: ['accounts'] });
            void preview.refetch();
          }}
        />
      ) : null}
    </div>
  );
  return layout
    ? layout({ checks, summary, start: { label: startLabel, disabled: startDisabled, run: () => start.mutate() } })
    : checks;
}
