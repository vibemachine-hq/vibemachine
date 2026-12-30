/**
 * Network test devices on the Nodes page (task VM-3120): devices runs reach over SSH. Who holds each one, whether it
 * answers, and "in use by me" for the owner; add and edit in a dialog.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { NetworkDeviceCreate, NetworkDevicePatch, NetworkDeviceView, SecretInput } from '@vibem/shared';
import { Plus } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { useNow } from '../lib/pageClock.js';
import { AREA, INPUT } from '../ui/fields.js';
import { ago, fullTime } from '../ui/format.js';
import { Card, CardHeader, errorWithoutData, Note, Pill, QueryLoadError, QueryRefreshError } from '../ui/kit.js';
import { ProjectsField } from '../ui/ProjectsField.js';
import { runHref } from '../ui/projects.js';
import { SecretField } from '../ui/SecretField.js';
import { useErrorText } from '../ui/simple.js';
import { Button, Dialog } from './controls.js';
import { deviceProjectsText } from './deviceForm.js';

export const NETWORK_DEVICES_KEY = ['network-devices'] as const;

/** The devices with their state; holds and checks change without an edit, so it is read again every 15 s. */
export function useNetworkDevices() {
  return useQuery({
    queryKey: NETWORK_DEVICES_KEY,
    queryFn: async () => (await api.ops.getNetworkDevices({})).items as NetworkDeviceView[],
    refetchInterval: 15_000,
  });
}

function StatePills({ d, now }: { d: NetworkDeviceView; now: number }) {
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

export function NetworkDevicesCard() {
  const qc = useQueryClient();
  const errorText = useErrorText();
  const q = useNetworkDevices();
  const now = useNow(30_000);
  const [editing, setEditing] = useState<NetworkDeviceView | 'new' | null>(null);
  const [using, setUsing] = useState<NetworkDeviceView | null>(null);
  const free = useMutation({
    mutationFn: (d: NetworkDeviceView) => api.ops.useNetworkDevice({ params: { dev: d.id }, body: { in_use: false } }),
    onSettled: () => void qc.invalidateQueries({ queryKey: NETWORK_DEVICES_KEY }),
  });
  const devices = q.data ?? [];
  return (
    <Card>
      <CardHeader
        title="Network test devices"
        right={
          <Button onClick={() => setEditing('new')} label="Add network device">
            <Plus size={14} aria-hidden /> Add
          </Button>
        }
      />
      {errorWithoutData(q) ? <QueryLoadError what="the network devices" q={q} /> : null}
      <QueryRefreshError what="the network devices" q={q} />
      {q.isPending ? <Note>Loading…</Note> : null}
      {q.data && devices.length === 0 ? (
        <Note>
          None yet. Add a device runs reach over SSH, like a board or another machine. A task asks for it by name and
          has it alone until its run ends.
        </Note>
      ) : null}
      {free.error ? <Note tone="red">{errorText(free.error)}</Note> : null}
      {devices.length ? (
        <ul className="divide-y divide-bd" aria-label="Network test devices">
          {devices.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 text-[13px]">
              <div className="min-w-0 basis-full md:basis-0 md:flex-1">
                <div className="font-[600] break-words">{d.name}</div>
                <div className="font-mono text-[11px] [overflow-wrap:anywhere] text-tx3">
                  {`${d.username ? `${d.username}@` : ''}${d.host}:${d.port}`}
                </div>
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
                <Button onClick={() => setEditing(d)} label={`Edit ${d.name}`}>
                  Edit…
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {editing ? <EditDialog device={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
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

function UseDialog({ device: d, onClose }: { device: NetworkDeviceView; onClose: () => void }) {
  const id = useId();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const [choice, setChoice] = useState<keyof typeof DURATIONS>('');
  const [time, setTime] = useState('');
  const [note, setNote] = useState('');
  const save = useMutation({
    mutationFn: (until: string | null) =>
      api.ops.useNetworkDevice({ params: { dev: d.id }, body: { in_use: true, until, note } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: NETWORK_DEVICES_KEY });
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

function EditDialog({ device: d, onClose }: { device: NetworkDeviceView | null; onClose: () => void }) {
  const id = useId();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const [form, setForm] = useState({
    name: d?.name ?? '',
    host: d?.host ?? '',
    port: String(d?.port ?? 22),
    username: d?.username ?? '',
    notes: d?.notes ?? '',
    all_projects: d?.all_projects ?? false,
    allowed_projects: d?.allowed_projects ?? [],
  });
  const [credential, setCredential] = useState<SecretInput | null>(null);
  const [removing, setRemoving] = useState(false);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const done = () => {
    void qc.invalidateQueries({ queryKey: NETWORK_DEVICES_KEY });
    onClose();
  };
  const port = Number(form.port);
  const ready = !!form.name.trim() && !!form.host.trim() && Number.isInteger(port) && port > 0 && port < 65_536;
  const save = useMutation({
    mutationFn: async () => {
      const body: NetworkDeviceCreate & NetworkDevicePatch = { ...form, port, ...(credential ? { credential } : {}) };
      if (d) await api.ops.updateNetworkDevice({ params: { dev: d.id }, body }, { ifVersion: d.version });
      else await api.ops.createNetworkDevice({ body });
    },
    onSuccess: done,
  });
  const remove = useMutation({
    mutationFn: () => api.ops.deleteNetworkDevice({ params: { dev: d!.id } }),
    onSuccess: done,
  });
  const text = (key: 'name' | 'host' | 'username' | 'port', placeholder: string) => (
    <input
      id={`${id}-${key}`}
      className={INPUT}
      value={form[key]}
      placeholder={placeholder}
      {...(key === 'port' ? { inputMode: 'numeric' as const } : { maxLength: 100 })}
      onChange={(e) => set({ [key]: e.target.value })}
    />
  );
  const busy = save.isPending || remove.isPending;
  const error = save.error ?? remove.error;
  return (
    <Dialog
      size="form"
      title={d ? `Network device: ${d.name}` : 'Add network device'}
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
          {text('name', 'Lab Board')}
        </Field>
        <div className="grid grid-cols-[1fr_96px] gap-3">
          <Field label="Address" htmlFor={`${id}-host`}>
            {text('host', '192.0.2.20')}
          </Field>
          <Field label="Port" htmlFor={`${id}-port`}>
            {text('port', '22')}
          </Field>
        </div>
        <Field label="Login name" htmlFor={`${id}-username`}>
          {text('username', 'root')}
        </Field>
        <SecretField
          label="Password or private key"
          current={d?.credential ?? null}
          value={credential}
          onChange={setCredential}
          multiline
          upload
          hint="Only the run that holds the device gets it."
        />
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
