/**
 * Run access as one ladder (task VM-1755): container → + Docker in runs → + test machines → host access → full access,
 * one line each, at the top of Settings › Safety (global and project). Picking a step stages the values of today's keys
 * (`runAccessValues`) for the page's Save bar; nothing new is stored. The step a layer is at is read back from those
 * keys; values off the ladder show as exceptions. The details (memory limit, container user, per-mode runtime, setup
 * scripts) open under it as the usual setting rows. Steps with an owner-only key ask first and say which node setting
 * they also need, with how many nodes have it.
 */
import { useQuery } from '@tanstack/react-query';
import {
  nodeSetting,
  RUN_ACCESS,
  RUN_ACCESS_KEYS,
  RUN_ACCESS_STEP_KEYS,
  RUN_ACCESS_STEPS,
  runAccessOf,
  runAccessValues,
  runAccessValuesFrom,
  type Node,
  type NodeSettingKey,
  type RunAccessStep,
} from '@vibem/shared';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ExpertOnly, OnDemand, PLAIN_ACCESS_LINES, plainTerm, useKitMode } from '../../ui/simple.js';
import { api } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Pill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { configValue, stageValue } from './GeneralSettings.js';
import { rovingTabIndex } from '../../ui/ariaKeys.js';

/** Whether a node has the setting a step needs. */
export function nodeAllows(n: Pick<Node, 'effective_settings'>, step: RunAccessStep): boolean {
  const need = RUN_ACCESS[step].nodeSetting;
  if (!need) return true;
  const value = nodeSetting(n.effective_settings as Record<string, unknown> | undefined, need.key as NodeSettingKey);
  return Array.isArray(value) ? (value as readonly string[]).includes('host') : value === true;
}

/** Whether picking a step turns an owner-only key on (test machines, full access): the ladder asks first then. */
export function turnsOwnerKeyOn(step: RunAccessStep, valueOf: (path: string) => unknown): boolean {
  const want = runAccessValues(step);
  return (
    (want['test_machines.enabled'] === true && valueOf('test_machines.enabled') !== true) ||
    (want.full_access === true && valueOf('full_access') !== true)
  );
}

/** The ladder's rows of a page (the details), in the order of the ladder's keys. */
export function ladderRows(rows: readonly ConfigRow[]): ConfigRow[] {
  return RUN_ACCESS_KEYS.flatMap((k) => rows.filter((r) => r.path === k));
}

/** Steps simple mode always shows (VM-2206): container and Docker; the step in use shows too. */
const PLAIN_STEPS = 2;

export function RunAccessLadder({
  rows,
  editing,
  layer,
  details,
  open: openFromLink = false,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
  /** The detail rows as the page's setting table. */
  details: (rows: ConfigRow[]) => ReactNode;
  /** A `?setting=` link to one of the ladder's keys opens the details. */
  open?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<RunAccessStep | null>(null);
  const nodes = useQuery({
    queryKey: ['nodes', 'list', 'run-access'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    staleTime: 60_000,
  });
  const valueOf = (path: string) => configValue(rows, editing, path);
  const mode = useKitMode();
  const plain = mode === 'simple';
  const { step: current, exceptions } = runAccessOf(runAccessValuesFrom(valueOf), (m) => plainTerm(m, mode));
  const lineOf = (step: RunAccessStep) => (plain ? PLAIN_ACCESS_LINES[step] : undefined) ?? RUN_ACCESS[step].line;
  const node = plainTerm('node', mode);
  const staged = RUN_ACCESS_STEP_KEYS.some((k) => editing.pending.has(k));
  const pick = (step: RunAccessStep) => {
    for (const [path, value] of Object.entries(runAccessValues(step))) stageValue(rows, editing, path, value);
    setAsking(null);
  };
  const choose = (step: RunAccessStep) => {
    if (step === current && exceptions.length === 0) return;
    const raises = turnsOwnerKeyOn(step, valueOf);
    if (raises) setAsking(step);
    else pick(step);
  };
  const intro =
    layer === 'project'
      ? 'How much of a machine this project’s runs may use.'
      : 'How much of a machine runs may use; a project can set its own.';
  const whom = layer === 'project' ? 'this project' : 'every project';
  const showDetails = open || openFromLink;
  // Simple mode (VM-2206): steps 1–2 and the step in use; the others on demand, a step's node prerequisite only when
  // it is the one picked, no Details expander (a link to one of its keys still opens it) and no nodes note.
  const stepButton = (step: RunAccessStep, i: number) => {
    const info = RUN_ACCESS[step];
    const on = step === current;
    const allowing = nodes.data?.filter((n) => nodeAllows(n, step)).length;
    return (
      <button
        key={step}
        type="button"
        role="radio"
        aria-checked={on}
        data-step={step}
        tabIndex={rovingTabIndex(RUN_ACCESS_STEPS, i, (x) => x === current)}
        onClick={() => choose(step)}
        className={`flex w-full min-w-0 items-start gap-3 px-4 py-2.5 text-start max-md:py-3 ${on ? 'bg-s2' : 'hover:bg-s2'}`}
      >
        <span
          aria-hidden="true"
          className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold ${on ? 'border-ac bg-ac text-ac-tx' : 'border-bd text-tx3'}`}
        >
          {i + 1}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={`text-[13px] ${on ? 'font-semibold text-tx' : 'text-tx'}`}>
              {i > 0 && i < 3 ? `+ ${info.label}` : info.label}
            </span>
            {info.ownerOnly ? <Pill tone="red">owner only</Pill> : null}
          </span>
          <span className="text-[12px] text-tx2">{lineOf(step)}</span>
          {info.nodeSetting && (!plain || on) ? (
            <span className="text-[12px] text-tx3">
              {`Needs the ${node} setting ${info.nodeSetting.label}`}
              {allowing === undefined
                ? '.'
                : ` — ${allowing} of ${nodes.data!.length} ${node}${nodes.data!.length === 1 ? '' : 's'} ${allowing === 1 ? 'has' : 'have'} it.`}
            </span>
          ) : null}
          {on && exceptions.length ? (
            <span className="text-[12px] text-yellow" data-testid="run-access-exceptions">
              {`Except: ${exceptions.join('; ')}.`}
            </span>
          ) : null}
        </span>
      </button>
    );
  };
  return (
    <Card>
      <CardHeader
        title="Run access"
        right={
          <span className="flex items-center gap-2">
            {staged ? <Pill tone="yellow">unsaved</Pill> : null}
            <Pill tone={current === 'full' || current === 'host' ? 'red' : current === 'container' ? 'gray' : 'yellow'}>
              {RUN_ACCESS[current].label}
            </Pill>
          </span>
        }
      />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx3">
        <span className="block max-w-[72ch]">{`${intro} Each step adds to the one before; pick one and save.`}</span>
      </p>
      <div role="radiogroup" aria-label="Run access" data-arrows="focus" className="flex flex-col divide-y divide-bd">
        {plain ? (
          <>
            {RUN_ACCESS_STEPS.filter((s, i) => i < PLAIN_STEPS || s === current).map((s) =>
              stepButton(s, RUN_ACCESS_STEPS.indexOf(s)),
            )}
            {RUN_ACCESS_STEPS.some((s, i) => i >= PLAIN_STEPS && s !== current) ? (
              <OnDemand label="More access levels" className="px-4 py-1">
                <div className="flex flex-col divide-y divide-bd">
                  {RUN_ACCESS_STEPS.map((s, i) => (i >= PLAIN_STEPS && s !== current ? stepButton(s, i) : null))}
                </div>
              </OnDemand>
            ) : null}
          </>
        ) : (
          RUN_ACCESS_STEPS.map((step, i) => stepButton(step, i))
        )}
      </div>
      {plain && !openFromLink ? null : (
        <div className="border-t border-bd">
          <button
            type="button"
            aria-expanded={showDetails}
            onClick={() => setOpen((o) => !o)}
            className="flex w-full items-center gap-2 px-4 py-2.5 text-start text-[12px] text-tx2 hover:bg-s2 max-md:py-3"
          >
            {showDetails ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            Details: runtime per mode, container user, memory limit of run containers, host setup scripts
          </button>
          {showDetails ? <div className="border-t border-bd">{details(ladderRows(rows))}</div> : null}
        </div>
      )}
      <ExpertOnly>
        <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
          Nodes decide too:{' '}
          <Link to="/nodes" className="text-blue hover:underline">
            Nodes
          </Link>{' '}
          › a node’s Settings. Test machines, full access and the host root setup script stay yours: controllers cannot
          change them.
        </p>
      </ExpertOnly>
      {asking ? (
        <Dialog
          title={`${RUN_ACCESS[asking].label} for ${whom}?`}
          onClose={() => setAsking(null)}
          actions={
            <>
              <Button onClick={() => setAsking(null)}>Cancel</Button>
              <Button kind="danger" onClick={() => pick(asking)}>
                Stage it
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-2">
            <p>{lineOf(asking)}</p>
            {RUN_ACCESS_STEPS.slice(0, RUN_ACCESS_STEPS.indexOf(asking) + 1)
              .filter((s) => RUN_ACCESS[s].ownerOnly)
              .map((s) => (
                <p key={s} className="text-red">
                  {`${RUN_ACCESS[s].label}: only you can turn it on, and only ${node}s with ${RUN_ACCESS[s].nodeSetting!.label} take such runs.`}
                </p>
              ))}
            <p className="text-tx3">Nothing changes until you save.</p>
          </div>
        </Dialog>
      ) : null}
    </Card>
  );
}
