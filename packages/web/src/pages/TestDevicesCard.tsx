/**
 * Test devices on the Nodes page (task VM-3120): every real device runs test on, whatever connects it. Who holds each
 * one, whether it answers, and "in use by me" for the owner; add, edit and pair in dialogs. Below them what nodes found
 * and nobody added yet (task VM-3128).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  attachedDevice,
  CONNECTIONS,
  connectionAddress,
  factsText,
  type Device,
  type SecretInput,
  type TestDeviceConnection,
  type TestDeviceConnectionType,
  type TestDeviceProposal,
  type TestDeviceView,
} from '@vibem/shared';
import { Plus } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { useNow } from '../lib/pageClock.js';
import { AREA, INPUT } from '../ui/fields.js';
import { ago, fullTime } from '../ui/format.js';
import { Card, CardHeader, errorWithoutData, Note, Pill, QueryLoadError, QueryRefreshError } from '../ui/kit.js';
import { useNodesQuery } from '../ui/nodeDown.js';
import { ProjectsField } from '../ui/ProjectsField.js';
import { runHref } from '../ui/projects.js';
import { SecretField } from '../ui/SecretField.js';
import { useErrorText } from '../ui/simple.js';
import { Button, Dialog } from './controls.js';
import { deviceProjectsText } from './deviceForm.js';

export const TEST_DEVICES_KEY = ['test-devices'] as const;

/** The devices with their state; holds and checks change without an edit, so it is read again every 15 s. */
export function useTestDevices() {
  return useQuery({
    queryKey: TEST_DEVICES_KEY,
    queryFn: async () => (await api.ops.getTestDevices({})).items as TestDeviceView[],
    refetchInterval: 15_000,
  });
}

export const FOUND_DEVICES_KEY = [...TEST_DEVICES_KEY, 'found'] as const;

function useFoundDevices() {
  return useQuery({
    queryKey: FOUND_DEVICES_KEY,
    queryFn: async () => (await api.ops.getFoundTestDevices({})).items as TestDeviceProposal[],
    refetchInterval: 30_000,
  });
}

function FoundList({
  items,
  label,
  onAdd,
}: {
  items: readonly TestDeviceProposal[];
  label: string;
  onAdd: (p: TestDeviceProposal) => void;
}) {
  return (
    <ul className="divide-y divide-bd" aria-label={label}>
      {items.map((p) => {
        const { type } = p.connection;
        const where = CONNECTIONS[type].attached
          ? `node ${p.node.name}`
          : `${connectionAddress(p.connection)} · found by ${p.node.name}`;
        return (
          <li key={JSON.stringify(p.connection)} className="flex items-center gap-3 px-4 py-2 text-[13px]">
            <div className="min-w-0 flex-1">
              <div className="font-[600] [overflow-wrap:anywhere]">{p.name}</div>
              <div className="text-[12px] [overflow-wrap:anywhere] text-tx3">
                {[CONNECTIONS[type].title, where, p.serial && `serial ${p.serial}`].filter(Boolean).join(' · ')}
              </div>
            </div>
            <Button onClick={() => onAdd(p)} label={`Add ${p.name}`}>
              Add…
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/** What nodes found: Android devices openly, other machines with SSH folded, as a network may have many. */
function FoundDevices({ onAdd }: { onAdd: (p: TestDeviceProposal) => void }) {
  const q = useFoundDevices();
  const android = (q.data ?? []).filter((p) => CONNECTIONS[p.connection.type].adb);
  const others = (q.data ?? []).filter((p) => !CONNECTIONS[p.connection.type].adb);
  if (errorWithoutData(q)) return <QueryLoadError what="the devices nodes found" q={q} />;
  if (!android.length && !others.length) return null;
  return (
    <div className="border-t border-bd">
      <p className="px-4 pt-2.5 pb-1 text-[12px] text-tx2">Found, not added. No run gets one before you add it.</p>
      {android.length ? <FoundList items={android} label="Found Android devices" onAdd={onAdd} /> : null}
      {others.length ? (
        <details className={android.length ? 'border-t border-bd' : undefined}>
          <summary className="cursor-pointer px-4 py-2 text-[13px] text-tx2">
            {others.length === 1 ? '1 other machine with SSH' : `${others.length} other machines with SSH`}
          </summary>
          <FoundList items={others} label="Found machines with SSH" onAdd={onAdd} />
        </details>
      ) : null}
    </div>
  );
}

function StatePills({ d, now }: { d: TestDeviceView; now: number }) {
  return (
    <>
      {d.online ? (
        <Pill tone="green">online</Pill>
      ) : (
        <Pill tone={d.online === null ? 'gray' : 'yellow'}>
          {d.online === null
            ? 'not checked yet'
            : `offline · ${d.last_seen_at ? `seen ${ago(d.last_seen_at, now)}` : 'never seen'}`}
        </Pill>
      )}
      {d.owner_use ? (
        <Pill tone="blue">{`in use by you${d.owner_use.until ? ` until ${fullTime(d.owner_use.until)}` : ''}`}</Pill>
      ) : null}
      {d.all_projects || d.allowed_projects.length ? null : <Pill tone="yellow">{deviceProjectsText(d)}</Pill>}
    </>
  );
}

export function TestDevicesCard() {
  const qc = useQueryClient();
  const errorText = useErrorText();
  const q = useTestDevices();
  const now = useNow(30_000);
  const [editing, setEditing] = useState<TestDeviceView | 'new' | null>(null);
  const [adding, setAdding] = useState<TestDeviceProposal | null>(null);
  const [using, setUsing] = useState<TestDeviceView | null>(null);
  const [pairing, setPairing] = useState<TestDeviceView | null>(null);
  const free = useMutation({
    mutationFn: (d: TestDeviceView) => api.ops.useTestDevice({ params: { dev: d.id }, body: { in_use: false } }),
    onSettled: () => void qc.invalidateQueries({ queryKey: TEST_DEVICES_KEY }),
  });
  const devices = q.data ?? [];
  return (
    <Card>
      <CardHeader
        title="Test devices"
        right={
          <Button onClick={() => setEditing('new')} label="Add test device">
            <Plus size={14} aria-hidden /> Add
          </Button>
        }
      />
      {errorWithoutData(q) ? <QueryLoadError what="the test devices" q={q} /> : null}
      <QueryRefreshError what="the test devices" q={q} />
      {q.isPending ? <Note>Loading…</Note> : null}
      {q.data && devices.length === 0 ? (
        <Note>
          None yet. Add an Android device, a board or another machine: over Wi-Fi, SSH or the USB port of a node. A task
          asks for it by name and has it alone until its run ends.
        </Note>
      ) : null}
      {free.error ? <Note tone="red">{errorText(free.error)}</Note> : null}
      {devices.length ? (
        <ul className="divide-y divide-bd" aria-label="Test devices">
          {devices.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 text-[13px]">
              <div className="min-w-0 basis-full md:basis-0 md:flex-1">
                <div className="font-[600] break-words">{d.name}</div>
                <div className="text-[12px] [overflow-wrap:anywhere] text-tx3">
                  {`${CONNECTIONS[d.connection.type].title} · ${connectionAddress(d.connection, d.node?.name)}`}
                </div>
                {d.facts ? (
                  <div
                    className="text-[12px] [overflow-wrap:anywhere] text-tx2"
                    title={d.facts_at ? `read ${fullTime(d.facts_at)}` : undefined}
                  >
                    {factsText(d.facts)}
                  </div>
                ) : null}
                {d.holder ? (
                  <div className="text-[12px] text-tx2">
                    {'Held by '}
                    <Link
                      className="text-blue hover:underline"
                      to={runHref({ slug: d.holder.project ?? d.holder.project_id }, d.holder.run_id) ?? '#'}
                    >
                      {d.holder.task_key ? `the run of ${d.holder.task_key}` : 'a run'}
                    </Link>
                    {d.holder.project ? ` in ${d.holder.project}` : ''}
                    {d.owner_use ? '. It keeps the device until it ends; no new run gets it.' : ''}
                  </div>
                ) : null}
                {d.owner_use?.note ? (
                  <div className="text-[12px] [overflow-wrap:anywhere] text-tx2">{d.owner_use.note}</div>
                ) : null}
                {d.notes ? (
                  <div className="text-[12px] [overflow-wrap:anywhere] whitespace-pre-line text-tx3">{d.notes}</div>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <StatePills d={d} now={now} />
                {d.labels.map((l) => (
                  <Pill key={l}>{l}</Pill>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {d.owner_use ? (
                  <Button disabled={free.isPending} onClick={() => free.mutate(d)} label={`Free ${d.name}`}>
                    Free it
                  </Button>
                ) : (
                  <Button onClick={() => setUsing(d)} label={`Use ${d.name}`}>
                    I use it…
                  </Button>
                )}
                {d.connection.type === 'adb_wifi' ? (
                  <Button onClick={() => setPairing(d)} label={`Pair ${d.name}`}>
                    Pair…
                  </Button>
                ) : null}
                <Button onClick={() => setEditing(d)} label={`Edit ${d.name}`}>
                  Edit…
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <FoundDevices onAdd={setAdding} />
      {adding ? <EditDialog device={null} found={adding} onClose={() => setAdding(null)} /> : null}
      {editing ? <EditDialog device={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      {pairing ? <PairDialog device={pairing} onClose={() => setPairing(null)} /> : null}
      {using ? <UseDialog device={using} onClose={() => setUsing(null)} /> : null}
    </Card>
  );
}

const DURATIONS = {
  '': 'Until I free it',
  '1': '1 hour',
  '2': '2 hours',
  '4': '4 hours',
  at: 'Until a time…',
} as const;

/** When the mark ends: null = never by itself, undefined = the time typed is missing or over. */
export function endOfUse(choice: keyof typeof DURATIONS, time: string, now: number): string | null | undefined {
  if (choice === '') return null;
  const at = choice === 'at' ? Date.parse(time) : now + Number(choice) * 3_600_000;
  return at > now ? new Date(at).toISOString() : undefined;
}

function UseDialog({ device: d, onClose }: { device: TestDeviceView; onClose: () => void }) {
  const id = useId();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const [choice, setChoice] = useState<keyof typeof DURATIONS>('');
  const [time, setTime] = useState('');
  const [note, setNote] = useState('');
  const save = useMutation({
    mutationFn: (until: string | null) =>
      api.ops.useTestDevice({ params: { dev: d.id }, body: { in_use: true, until, note } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: TEST_DEVICES_KEY });
      onClose();
    },
  });
  const until = endOfUse(choice, time, Date.now());
  return (
    <Dialog
      size="form"
      title={`Use ${d.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={save.isPending || until === undefined}
            onClick={() => save.mutate(endOfUse(choice, time, Date.now()) ?? null)}
          >
            Mark as in use
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px]">
        <p className="text-tx2">
          {d.holder
            ? 'No new run gets it. The run that holds it now keeps it until it ends.'
            : 'No run gets it while you use it.'}
        </p>
        <Field label="How long" htmlFor={`${id}-for`}>
          <select
            id={`${id}-for`}
            className={INPUT}
            value={choice}
            onChange={(e) => setChoice(e.target.value as keyof typeof DURATIONS)}
          >
            {(['', '1', '2', '4', 'at'] as const).map((k) => (
              <option key={k} value={k}>
                {DURATIONS[k]}
              </option>
            ))}
          </select>
        </Field>
        {choice === 'at' ? (
          <Field label="Until" htmlFor={`${id}-until`} hint={time && until === undefined ? 'This time is over.' : null}>
            <input
              id={`${id}-until`}
              type="datetime-local"
              className={INPUT}
              value={time}
              onChange={(e) => setTime(e.target.value)}
            />
          </Field>
        ) : null}
        <Field label="Note (optional)" htmlFor={`${id}-note`}>
          <input
            id={`${id}-note`}
            className={INPUT}
            maxLength={200}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
        {save.error ? <Note tone="red">{errorText(save.error)}</Note> : null}
      </div>
    </Dialog>
  );
}

function Field(p: { label: string; htmlFor: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label className="text-[12px] text-tx2" htmlFor={p.htmlFor}>
        {p.label}
      </label>
      {p.children}
      {p.hint ? <span className="text-[12px] text-tx3">{p.hint}</span> : null}
    </div>
  );
}

/** Android asks once whether VibeMachine's key may in: by a pairing code (Android 11+) or a question on its screen. */
function PairDialog({ device: d, onClose }: { device: TestDeviceView; onClose: () => void }) {
  const id = useId();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const [withCode, setWithCode] = useState(true);
  const [port, setPort] = useState('');
  const [code, setCode] = useState('');
  const pair = useMutation({
    mutationFn: () =>
      api.ops.authorizeTestDevice({
        params: { dev: d.id },
        body: withCode ? { pairing: { port: Number(port), code: code.trim() } } : {},
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: TEST_DEVICES_KEY });
      onClose();
    },
  });
  const ready = !withCode || (validPort(port) && /^\d{6}$/.test(code.trim()));
  return (
    <Dialog
      size="form"
      title={`Pair ${d.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={pair.isPending || !ready} onClick={() => pair.mutate()}>
            {pair.isPending ? 'Connecting…' : withCode ? 'Pair' : 'Connect'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px]">
        <Field label="How the device lets VibeMachine in" htmlFor={`${id}-how`}>
          <select
            id={`${id}-how`}
            className={INPUT}
            value={withCode ? 'code' : 'ask'}
            onChange={(e) => setWithCode(e.target.value === 'code')}
          >
            <option value="code">With a pairing code (Android 11 or newer)</option>
            <option value="ask">It asks on its screen</option>
          </select>
        </Field>
        {withCode ? (
          <>
            <p className="text-tx2">
              On the device open Developer options, Wireless debugging, Pair device with pairing code. Keep that dialog
              open: its port is another one than the port of the device here.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Pairing port" htmlFor={`${id}-port`}>
                <input
                  id={`${id}-port`}
                  className={INPUT}
                  inputMode="numeric"
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                />
              </Field>
              <Field label="Code" htmlFor={`${id}-code`}>
                <input
                  id={`${id}-code`}
                  className={INPUT}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </Field>
            </div>
          </>
        ) : (
          <p className="text-tx2">Press Connect, then tap Always allow on the device within 30 seconds.</p>
        )}
        {pair.error ? <Note tone="red">{errorText(pair.error)}</Note> : null}
      </div>
    </Dialog>
  );
}

const validPort = (text: string) => /^\d+$/.test(text.trim()) && Number(text) > 0 && Number(text) < 65_536;

const CREDENTIAL_FIELD = {
  login: { label: 'Password or private key', hint: 'Only the run that holds the device gets it.' },
  adb_key: {
    label: 'ADB private key (optional)',
    hint: 'Without one VibeMachine makes a key for this device. Only the run that holds it gets the key.',
  },
} as const;

/** The devices of all nodes a connection of this type can use, and the one it uses now. */
export function attachable(
  nodes: readonly { name: string; devices: readonly Device[] }[],
  type: TestDeviceConnectionType,
  taken: ReadonlySet<string>,
): { id: string; text: string }[] {
  return nodes.flatMap((n) =>
    n.devices
      .filter((d) => !taken.has(d.id))
      .filter((d) =>
        type === 'adb_usb'
          ? d.kind === 'usb' && !!d.match.serial
          : ['usb', 'serial', 'block', 'other'].includes(d.kind),
      )
      .map((d) => ({
        id: d.id,
        text: `${n.name}: ${d.label || d.name} (${d.kind}${d.match.serial ? `, ${d.match.serial}` : ''}${d.match.serial_shared && d.match.path ? ` at port ${d.match.path}` : ''}${d.connected ? '' : ', unplugged'})`,
      })),
  );
}

function EditDialog({
  device: d,
  found,
  onClose,
}: {
  device: TestDeviceView | null;
  /** A new device starts with what a node found. */
  found?: TestDeviceProposal;
  onClose: () => void;
}) {
  const id = useId();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const was = d?.connection ?? found?.connection;
  const [form, setForm] = useState({
    name: d?.name ?? found?.name ?? '',
    type: was?.type ?? ('ssh' as TestDeviceConnectionType),
    host: was && 'host' in was ? was.host : '',
    port: was && 'port' in was ? String(was.port) : '',
    username: was?.type === 'ssh' ? was.username : '',
    device_id: was && 'device_id' in was ? was.device_id : '',
    labels: d?.labels.join(', ') ?? '',
    notes: d?.notes ?? '',
    all_projects: d?.all_projects ?? false,
    allowed_projects: d?.allowed_projects ?? [],
  });
  const nodes = useNodesQuery();
  const known = useTestDevices();
  const [credential, setCredential] = useState<SecretInput | null>(null);
  const [removing, setRemoving] = useState(false);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const done = () => {
    void qc.invalidateQueries({ queryKey: TEST_DEVICES_KEY });
    onClose();
  };
  const info = CONNECTIONS[form.type];
  const defaultPort = form.type === 'ssh' ? '22' : '5555';
  const port = form.port.trim() || defaultPort;
  const taken = new Set((known.data ?? []).flatMap((x) => (x.id === d?.id ? [] : (attachedDevice(x) ?? []))));
  const choices = info.attached ? attachable(nodes.data ?? [], form.type, taken) : [];
  const ready =
    !!form.name.trim() &&
    (info.attached ? choices.some((c) => c.id === form.device_id) : !!form.host.trim() && validPort(port));
  const connection = (): TestDeviceConnection => {
    const { type, device_id } = form;
    if (type === 'adb_usb' || type === 'node') return { type, device_id };
    const at = { host: form.host.trim(), port: Number(port) };
    return type === 'ssh' ? { type, ...at, username: form.username.trim() } : { type, ...at };
  };
  const save = useMutation({
    mutationFn: async () => {
      const { name, notes, all_projects, allowed_projects } = form;
      const labels = form.labels
        .split(',')
        .map((l) => l.trim())
        .filter(Boolean);
      const body = {
        ...{ name, connection: connection(), labels, notes, all_projects, allowed_projects },
        ...(credential && info.credential ? { credential } : {}),
      };
      if (d) await api.ops.updateTestDevice({ params: { dev: d.id }, body }, { ifVersion: d.version });
      else await api.ops.createTestDevice({ body });
    },
    onSuccess: done,
  });
  const remove = useMutation({
    mutationFn: () => api.ops.deleteTestDevice({ params: { dev: d!.id } }),
    onSuccess: done,
  });
  const text = (key: 'name' | 'host' | 'username' | 'port' | 'labels', placeholder: string) => (
    <input
      id={`${id}-${key}`}
      className={INPUT}
      value={form[key]}
      placeholder={placeholder}
      {...(key === 'port' ? { inputMode: 'numeric' as const } : { maxLength: key === 'labels' ? 1000 : 100 })}
      onChange={(e) => set({ [key]: e.target.value })}
    />
  );
  const busy = save.isPending || remove.isPending;
  const error = save.error ?? remove.error;
  return (
    <Dialog
      size="form"
      title={d ? `Test device: ${d.name}` : 'Add test device'}
      onClose={onClose}
      actions={
        <>
          {d ? (
            <Button kind="danger" disabled={busy} onClick={() => (removing ? remove.mutate() : setRemoving(true))}>
              {removing ? 'Remove for good' : 'Remove…'}
            </Button>
          ) : null}
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy || !ready} onClick={() => save.mutate()}>
            {d ? 'Save' : 'Add'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px]">
        <Field label="Name" htmlFor={`${id}-name`} hint="Tasks ask for it by this name.">
          {text('name', 'Test phone')}
        </Field>
        <Field label="Connection" htmlFor={`${id}-type`}>
          <select
            id={`${id}-type`}
            className={INPUT}
            value={form.type}
            onChange={(e) => set({ type: e.target.value as TestDeviceConnectionType, port: '', device_id: '' })}
          >
            {(Object.keys(CONNECTIONS) as TestDeviceConnectionType[]).map((t) => (
              <option key={t} value={t}>
                {CONNECTIONS[t].title}
              </option>
            ))}
          </select>
        </Field>
        {info.attached ? (
          <Field
            label="Device"
            htmlFor={`${id}-device`}
            hint={
              nodes.data && !choices.length
                ? 'No node has such a device. Plug it into a node; it shows up here within a minute.'
                : 'Runs that need it start on its node.'
            }
          >
            <select
              id={`${id}-device`}
              className={INPUT}
              value={form.device_id}
              onChange={(e) => set({ device_id: e.target.value })}
            >
              <option value="">Choose a device</option>
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.text}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <div className="grid grid-cols-[1fr_96px] gap-3">
            <Field label="Address" htmlFor={`${id}-host`}>
              {text('host', '192.0.2.20')}
            </Field>
            <Field label="Port" htmlFor={`${id}-port`}>
              {text('port', defaultPort)}
            </Field>
          </div>
        )}
        {form.type === 'ssh' ? (
          <Field label="Login name" htmlFor={`${id}-username`}>
            {text('username', 'root')}
          </Field>
        ) : null}
        {info.credential ? (
          <SecretField
            label={CREDENTIAL_FIELD[info.credential].label}
            current={was?.type === form.type ? (d?.credential ?? null) : null}
            value={credential}
            onChange={setCredential}
            multiline
            upload
            hint={CREDENTIAL_FIELD[info.credential].hint}
          />
        ) : null}
        <Field label="Labels" htmlFor={`${id}-labels`} hint="What it is good for, comma-separated.">
          {text('labels', 'tv, arm64')}
        </Field>
        <ProjectsField
          legend="Projects whose runs may use it"
          choice={{ all: form.all_projects, selected: form.allowed_projects }}
          onChange={(c) => set({ all_projects: c.all, allowed_projects: [...c.selected] })}
          none="no run gets it."
        />
        <Field label="Notes for the run" htmlFor={`${id}-notes`}>
          <textarea
            id={`${id}-notes`}
            className={AREA}
            maxLength={4000}
            value={form.notes}
            placeholder="Firmware, what must not be touched"
            onChange={(e) => set({ notes: e.target.value })}
          />
        </Field>
        {error ? <Note tone="red">{errorText(error)}</Note> : null}
      </div>
    </Dialog>
  );
}
