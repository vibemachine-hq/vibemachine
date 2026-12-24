/**
 * Gate webhooks (task VM-2824): the one editor of `gate_hooks` in Settings › Safety, on the platform and project pages.
 * The row is always there, empty or not; each webhook shows its gate, address, signature and time limit with Edit and
 * Remove, "Add webhook" opens the same form. Every change is staged for the page's Save bar.
 */
import type { SecretInput } from '@vibem/shared';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { FieldChangeLine } from '../../ui/ConfigChanges.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { ErrorLine, Pill } from '../../ui/kit.js';
import { SecretField, StoredIn, useSecrets } from '../../ui/SecretField.js';
import { Button, INPUT, Toggle } from '../controls.js';
import { NOT_ALLOWED } from './CheckAction.js';
import {
  DEFAULT_HOOK_TIMEOUT_S,
  freeGates,
  GATE_HOOKS_KEY,
  gateHookEntries,
  gateLabel,
  hookErrors,
  hookPath,
  parseTimeout,
  removeHook,
  stageHook,
  webhookProblem,
  type GateHook,
  type GateHookEntry,
} from './gateHooksModel.js';
import { configValue } from './GeneralSettings.js';

interface GateHooksProps {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
  /** Project pages: link to the platform's setting. */
  inheritHref?: ((path: string) => string) | undefined;
}

export function GateHooks(props: GateHooksProps) {
  const me = useMe().data;
  return <GateHooksView {...props} refused={me && me.scope !== 'owner' ? NOT_ALLOWED : null} />;
}

/** The view; `refused` = why the reader may not change webhooks (the buttons are off and it is shown). */
export function GateHooksView({
  rows,
  editing,
  layer,
  inheritHref,
  refused = null,
  initialOpen = null,
}: GateHooksProps & {
  refused?: string | null;
  /** The form open at first: a gate's, or `''` for a new webhook. */
  initialOpen?: string | null;
}) {
  const [open, setOpen] = useState<string | null>(initialOpen);
  const entries = gateHookEntries(rows, editing.pending, layer);
  const gates = configValue(rows, editing, 'gates');
  const active = Array.isArray(gates) ? (gates as string[]) : [];
  const free = freeGates(active, entries);
  const off = refused !== null || editing.saving;
  return (
    <div data-setting={GATE_HOOKS_KEY} className="flex min-w-0 flex-col gap-2.5 border-t border-bd px-4 py-2.5">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <h3 className="text-[13px] text-tx">Gate webhooks</h3>
          <p className="font-mono text-[11px] text-tx3">{GATE_HOOKS_KEY}</p>
          <p className="mt-0.5 max-w-[72ch] text-[12px] text-tx3">
            When you approve a gated action, the master calls the webhook of its gate, for example to start a deploy. A
            gate without one only lets the waiting agent go on.
          </p>
        </div>
        {open === '' ? null : (
          <Button
            disabled={off || free.length === 0}
            title={refused ?? (free.length === 0 ? 'Every gate has a webhook' : undefined)}
            onClick={() => setOpen('')}
          >
            Add webhook
          </Button>
        )}
      </div>
      {refused ? <p className="text-[12px] text-tx3">{refused}</p> : null}
      {open === '' ? (
        <HookForm
          gates={free}
          active={active}
          saving={editing.saving}
          onCancel={() => setOpen(null)}
          onSubmit={(gate, hook) => {
            stageHook(editing, gate, hook, undefined);
            setOpen(null);
          }}
        />
      ) : null}
      {entries.length === 0 ? (
        open === '' ? null : (
          <p className="text-[12px] text-tx3">No webhooks (the default).</p>
        )
      ) : (
        <ul aria-label="Gate webhooks" className="flex min-w-0 flex-col divide-y divide-bd rounded-md border border-bd">
          {entries.map((e) => (
            <li key={e.gate} data-gate={e.gate} className="flex min-w-0 flex-col gap-2 px-3 py-2.5">
              <HookLine
                entry={e}
                active={active}
                layer={layer}
                inheritHref={inheritHref}
                off={off}
                editing={open === e.gate}
                onEdit={() => setOpen(e.gate)}
                onRemove={() => {
                  removeHook(editing, e);
                  if (open === e.gate) setOpen(null);
                }}
                onUndo={() => {
                  editing.undo(hookPath(e.gate));
                  if (open === e.gate) setOpen(null);
                }}
              />
              {hookErrors(editing.fieldErrors, e.gate).map((message) => (
                <ErrorLine key={message} className="text-[12px]">
                  {message}
                </ErrorLine>
              ))}
              {open === e.gate ? (
                <HookForm
                  entry={e}
                  gates={[e.gate]}
                  active={active}
                  saving={editing.saving}
                  onCancel={() => setOpen(null)}
                  onSubmit={(gate, hook) => {
                    stageHook(editing, gate, hook, e);
                    setOpen(null);
                  }}
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function HookLine({
  entry,
  active,
  layer,
  inheritHref,
  off,
  editing,
  onEdit,
  onRemove,
  onUndo,
}: {
  entry: GateHookEntry;
  active: readonly string[];
  layer: 'global' | 'project';
  inheritHref?: ((path: string) => string) | undefined;
  off: boolean;
  editing: boolean;
  onEdit: () => void;
  onRemove: () => void;
  onUndo: () => void;
}) {
  const secrets = useSecrets().data;
  const { gate, hook, staged, own, lower } = entry;
  const label = gateLabel(gate);
  const path = hookPath(gate);
  const removed = staged === 'removed';
  return (
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1 text-[12px] text-tx2">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-semibold [overflow-wrap:anywhere] text-tx">{label}</span>
          {staged === 'set' ? <Pill tone="yellow">not saved yet</Pill> : null}
          {removed ? <Pill tone="yellow">removed when you save</Pill> : null}
          {layer === 'project' && own && !staged ? <Pill tone="blue">set here</Pill> : null}
          {layer === 'project' && !own && !staged ? (
            inheritHref ? (
              <Link
                to={inheritHref(GATE_HOOKS_KEY)}
                className="text-tx3 hover:text-tx hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
              >
                inherited from platform →
              </Link>
            ) : (
              <span className="text-tx3">inherited from platform</span>
            )
          ) : null}
        </span>
        <span
          data-setting={`${path}.webhook`}
          className={`font-mono [overflow-wrap:anywhere] ${removed ? 'line-through' : 'text-tx'}`}
        >
          {hook.webhook}
        </span>
        <span data-setting={`${path}.secret`} className="min-w-0">
          {typeof hook.secret === 'string' ? (
            <StoredIn name={hook.secret} secrets={secrets} />
          ) : hook.secret ? (
            'Signed with a new secret, stored in the vault when you save'
          ) : (
            'Not signed'
          )}
        </span>
        <span data-setting={`${path}.timeout_seconds`}>
          {hook.timeout === null
            ? `Time limit ${DEFAULT_HOOK_TIMEOUT_S} s (the default)`
            : `Time limit ${hook.timeout} s`}
        </span>
        {removed && lower ? (
          <span className="[overflow-wrap:anywhere] text-tx3">{`After that the platform's applies: ${lower.webhook}`}</span>
        ) : null}
        {active.includes(gate) ? null : <InactiveGate label={label} />}
        <FieldChangeLine path={path} />
      </div>
      <span className="flex shrink-0 flex-wrap items-center gap-2">
        {staged ? (
          <Button label={`Undo the change of the ${label} webhook`} disabled={off} onClick={onUndo}>
            Undo
          </Button>
        ) : null}
        {removed || editing ? null : (
          <Button label={`Edit the ${label} webhook`} disabled={off} onClick={onEdit}>
            Edit
          </Button>
        )}
        {own && !removed ? (
          <Button label={`Remove the ${label} webhook`} disabled={off} onClick={onRemove}>
            Remove
          </Button>
        ) : null}
      </span>
    </div>
  );
}

function InactiveGate({ label }: { label: string }) {
  return (
    <span className="text-yellow">{`“${label}” is not among the gated actions, so this webhook is never called.`}</span>
  );
}

function HookForm({
  entry,
  gates,
  active,
  saving,
  onSubmit,
  onCancel,
}: {
  entry?: GateHookEntry;
  gates: readonly string[];
  active: readonly string[];
  saving: boolean;
  onSubmit: (gate: string, hook: GateHook) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const stored = entry?.hook.secret ?? null;
  const [gate, setGate] = useState(gates[0] ?? '');
  const [webhook, setWebhook] = useState(entry?.hook.webhook ?? '');
  const [signed, setSigned] = useState(stored !== null);
  const [secret, setSecret] = useState<SecretInput | null>(typeof stored === 'string' ? null : stored);
  const [timeout, setTimeoutText] = useState(entry?.hook.timeout ? String(entry.hook.timeout) : '');
  const [tried, setTried] = useState(false);
  const urlProblem = webhookProblem(webhook);
  const seconds = parseTimeout(timeout);
  // A picked secret is stored by its name; nothing entered keeps the stored one.
  const chosen = secret && typeof secret === 'object' && 'secret' in secret ? secret.secret : (secret ?? stored);
  const secretProblem = signed && !chosen ? 'Paste or pick a secret, or turn the signature off.' : null;
  const submit = () => {
    setTried(true);
    if (urlProblem || secretProblem || seconds === undefined || !gate) return;
    onSubmit(gate, { webhook: webhook.trim(), secret: signed ? chosen : null, timeout: seconds });
  };
  const field = 'flex min-w-0 flex-col gap-1 text-[12px] text-tx2';
  return (
    <form
      aria-label={entry ? `Edit the ${gateLabel(gate)} webhook` : 'Add a gate webhook'}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex w-full max-w-[560px] min-w-0 flex-col gap-3 rounded-md border border-bd bg-s1 p-3"
    >
      {entry ? null : (
        <label className={field}>
          Gate
          <select className={INPUT} value={gate} disabled={saving} onChange={(e) => setGate(e.target.value)}>
            {gates.map((g) => (
              <option key={g} value={g}>
                {gateLabel(g)}
              </option>
            ))}
          </select>
          {gate && !active.includes(gate) ? <InactiveGate label={gateLabel(gate)} /> : null}
        </label>
      )}
      <label className={field}>
        URL
        <input
          type="url"
          className={`${INPUT} font-mono`}
          value={webhook}
          placeholder="https://ci.example.com/hooks/publish"
          autoComplete="off"
          spellCheck={false}
          disabled={saving}
          aria-invalid={(tried && !!urlProblem) || undefined}
          aria-describedby={tried && urlProblem ? `${id}-url` : undefined}
          onChange={(e) => setWebhook(e.target.value)}
        />
        {tried && urlProblem ? (
          <span id={`${id}-url`} role="alert" className="text-red">
            {urlProblem}
          </span>
        ) : null}
      </label>
      <div className="flex min-w-0 flex-col gap-2">
        <span className="flex min-w-0 items-center gap-2 text-[12px] text-tx2">
          <Toggle on={signed} label="Sign the call" disabled={saving} onChange={setSigned} />
          <span>Sign the call, so the receiver can check that it comes from this master</span>
        </span>
        {signed ? (
          <SecretField
            label="Signing secret"
            current={typeof stored === 'string' ? stored : null}
            value={secret}
            onChange={setSecret}
            disabled={saving}
          />
        ) : null}
        {tried && secretProblem ? (
          <span role="alert" className="text-[12px] text-red">
            {secretProblem}
          </span>
        ) : null}
      </div>
      <label className={field}>
        Time limit in seconds
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={600}
          className={`${INPUT} max-w-32 font-mono`}
          value={timeout}
          placeholder={String(DEFAULT_HOOK_TIMEOUT_S)}
          disabled={saving}
          aria-invalid={seconds === undefined || undefined}
          onChange={(e) => setTimeoutText(e.target.value)}
        />
        {seconds === undefined ? (
          <span role="alert" className="text-red">
            A whole number from 1 to 600.
          </span>
        ) : (
          <span className="text-tx3">{`1–600; empty = ${DEFAULT_HOOK_TIMEOUT_S}`}</span>
        )}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button kind="primary" type="submit" disabled={saving}>
          {entry ? 'Apply' : 'Add'}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
        <span className="text-[12px] text-tx3">Takes effect when you save the page.</span>
      </div>
    </form>
  );
}
