/**
 * Settings › About › Server settings (VM-2847, expert mode): the `VIBEM_*` variables the master was started with, read
 * only, and the file and command that change them for this kind of install. The master sends no secret, only whether
 * one is set.
 */
import { useQuery } from '@tanstack/react-query';
import type { ServerEnvironment, ServerSetting } from '@vibem/shared';
import { useState } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { ApiError, api } from '../../lib/api.js';
import { CommandLine } from '../../ui/CommandLine.js';
import { Card, CardHeader, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { Segmented } from '../controls.js';
import { NOT_ALLOWED } from './CheckAction.js';

export const SERVER_ENV_KEY = ['system', 'environment'] as const;

const INSTALL: Record<ServerEnvironment['install'], string> = {
  docker: 'Docker',
  standalone: 'standalone',
  macos: 'macOS',
  sources: 'from sources',
};

/** The value in effect in words; `quiet` = it says that there is none. */
export function settingText(s: ServerSetting): { text: string; quiet: boolean } {
  if (s.secret) return { text: s.state === 'set' ? 'set (never shown)' : 'not set', quiet: s.state !== 'set' };
  if (s.state === 'unknown') return { text: 'not known: only Docker Compose reads it', quiet: true };
  if (s.state === 'unused') return { text: 'the HTTPS proxy is not in use', quiet: true };
  return s.value ? { text: s.value, quiet: false } : { text: 'not set', quiet: true };
}

export function ServerSettingsCard() {
  const me = useMe().data;
  const allowed = !me || me.scope === 'owner';
  const q = useQuery({
    queryKey: SERVER_ENV_KEY,
    queryFn: () => api.ops.getServerEnvironment({}) as Promise<ServerEnvironment>,
    staleTime: 60_000,
    enabled: allowed,
  });
  const refused = !allowed || (q.error instanceof ApiError && q.error.status === 403);
  return (
    <Card>
      <CardHeader title="Server settings" right={q.data ? <Pill tone="gray">{INSTALL[q.data.install]}</Pill> : null} />
      {refused ? (
        <Note>{NOT_ALLOWED}</Note>
      ) : q.data ? (
        <ServerSettingsView env={q.data} />
      ) : q.error ? (
        <div className="p-4">
          <QueryLoadError what="the server settings" q={q} />
        </div>
      ) : (
        <Note>Loading…</Note>
      )}
    </Card>
  );
}

export function ServerSettingsView({ env, only = 'changed' }: { env: ServerEnvironment; only?: 'changed' | 'all' }) {
  const [show, setShow] = useState(only);
  const changed = env.items.filter((i) => i.state === 'set');
  const list = show === 'all' ? env.items : changed;
  return (
    <>
      <div className="flex min-w-0 flex-col gap-2 px-4 py-3 text-[13px] text-tx2">
        <p>
          Read from the environment when the master started; they cannot be changed here.{' '}
          {env.file ? (
            <>
              Change them in <code className="font-mono text-[12px] [overflow-wrap:anywhere] text-tx">{env.file}</code>
              {env.command ? ', then restart the master:' : '.'}
            </>
          ) : null}
        </p>
        {env.command ? <CommandLine command={env.command} /> : null}
        {env.note ? <p className="text-[12px] text-tx3">{env.note}</p> : null}
        <Segmented
          label="Which server settings"
          value={show}
          options={['changed', 'all'] as const}
          labels={{ changed: `Changed ${changed.length}`, all: `All ${env.items.length}` }}
          onChange={setShow}
        />
      </div>
      {list.length === 0 ? (
        <p className="border-t border-bd px-4 py-3 text-[13px] text-tx3">Every setting has its default.</p>
      ) : (
        <ul aria-label="Server settings" className="divide-y divide-bd border-t border-bd">
          {list.map((s) => (
            <SettingRow key={s.name} setting={s} />
          ))}
        </ul>
      )}
    </>
  );
}

function SettingRow({ setting: s }: { setting: ServerSetting }) {
  const { text, quiet } = settingText(s);
  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-4 gap-y-1 px-4 py-2 text-[13px] max-md:grid-cols-1">
      <div className="min-w-0">
        <p className="font-mono text-[12px] font-semibold [overflow-wrap:anywhere]">{s.name}</p>
        <p className="text-[12px] break-words text-tx3">{s.meaning}</p>
      </div>
      <div className="min-w-0">
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className={`min-w-0 [overflow-wrap:anywhere] ${quiet ? 'text-tx3' : 'font-mono text-[12px] text-tx'}`}>
            {text}
          </span>
          {s.state === 'default' && s.value ? <Pill tone="tx3">default</Pill> : null}
        </p>
        <p className="text-[12px] [overflow-wrap:anywhere] text-tx3">
          {[
            s.state !== 'default' && s.default ? `default ${s.default}` : null,
            s.applies === 'first_start' ? 'counts only on a fresh install' : 'needs a restart',
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
    </li>
  );
}
