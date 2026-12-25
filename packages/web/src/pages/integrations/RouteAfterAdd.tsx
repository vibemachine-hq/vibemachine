/**
 * Right after a notify channel is added (VM-2194): a new channel receives nothing until the notification table routes
 * events to it, so the Add dialog goes on with "Send these here" — the events with the usual ones ticked
 * ({@link ROUTE_AFTER_ADD}) — and one real test message through the channel. Saving writes its name into those rows of
 * `notifications.routes` (Settings › Notifications shows the same table); Skip leaves it unrouted.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { NOTIFY_EVENTS, type ConfigDocument, type NotifyEvent } from '@vibem/shared';
import { Send } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import type { ConnectionResult } from '../../ui/connectionTest.js';
import { ErrorLine } from '../../ui/kit.js';
import { ConnectionResultView } from '../../ui/TestConnection.js';
import { Button, Dialog } from '../controls.js';
import { useKitMode } from '../../ui/simple.js';
import { notifyLabel } from '../settings/NotificationsSettings.js';
import { ROUTE_AFTER_ADD, routeToPatch } from './model.js';

/** The effective global config, as the Integrations tab reads it (one cache entry). */
export const EFFECTIVE_CONFIG_KEY = ['config', 'effective'] as const;

type Routes = Record<string, string[]>;

export function RouteAfterAdd({
  id,
  name,
  result,
  onClose,
}: {
  id: string;
  name: string;
  /** The test of the stored channel: shown unless it passed. */
  result?: ConnectionResult;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const mode = useKitMode();
  const config = useQuery({
    queryKey: EFFECTIVE_CONFIG_KEY,
    queryFn: () => api.ops.getConfig({ query: { effective: true } as never }) as Promise<ConfigDocument>,
    staleTime: 30_000,
  });
  const routes = (config.data?.effective as { notifications?: { routes?: Routes } } | undefined)?.notifications?.routes;
  const [picked, setPicked] = useState<ReadonlySet<NotifyEvent>>(() => new Set(ROUTE_AFTER_ADD));
  const save = useMutation({
    mutationFn: async () => {
      const patch = routeToPatch(name, picked, routes);
      if (patch) await api.ops.patchConfig({ body: patch as never }, { ifVersion: config.data!.version });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['config'] });
      onClose();
    },
  });
  const test = useMutation({
    mutationFn: () =>
      api.ops.testIntegrationNotify({ params: { ref: id } }) as Promise<{ ok: boolean; error: string | null }>,
  });
  const toggle = (e: NotifyEvent, on: boolean) =>
    setPicked((s) => {
      const next = new Set(s);
      if (on) next.add(e);
      else next.delete(e);
      return next;
    });
  return (
    <Dialog
      title={`${name} added`}
      onClose={onClose}
      anchor="top"
      actions={
        <>
          <Button onClick={onClose}>Skip</Button>
          <Button
            kind="primary"
            disabled={!config.data || picked.size === 0 || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? 'Saving…' : 'Send these here'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px] text-tx2" data-testid="route-after-add">
        {result && !result.ok ? (
          <div className="flex flex-col gap-1.5 border-b border-bd pb-3">
            <ConnectionResultView result={result} />
            {result.not_tested ? null : (
              <p>{`${name} is saved all the same: pick its events now, they reach it once it works. Its card shows the problem until a test passes.`}</p>
            )}
          </div>
        ) : null}
        <p>{`${name} gets nothing until events are routed to it. Send these here:`}</p>
        <fieldset className="flex min-w-0 flex-col gap-1.5" aria-label={`Events sent to ${name}`}>
          {NOTIFY_EVENTS.map((e) => {
            const already = routes?.[e]?.includes(name) ?? false;
            return (
              <label key={e} className="flex min-w-0 items-start gap-2 max-md:min-h-11">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={already || picked.has(e)}
                  disabled={already || save.isPending}
                  onChange={(ev) => toggle(e, ev.target.checked)}
                />
                <span className="min-w-0">
                  <span className="block text-tx">{notifyLabel(e, mode).label}</span>
                  <span className="block text-[12px] [overflow-wrap:anywhere] text-tx3">
                    {notifyLabel(e, mode).hint}
                  </span>
                </span>
              </label>
            );
          })}
        </fieldset>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button disabled={test.isPending} onClick={() => test.mutate()}>
            <Send size={14} aria-hidden="true" />
            {test.isPending ? 'Sending…' : 'Send a test message'}
          </Button>
          {test.data?.ok ? (
            <span className="text-[12px] text-green" role="status">{`Sent: check ${name}.`}</span>
          ) : null}
        </div>
        {test.error || (test.data && !test.data.ok) ? (
          <ErrorLine>
            {test.error ? errorMessage(test.error) : (test.data?.error ?? 'The test message failed.')}
          </ErrorLine>
        ) : null}
        {config.error ? <ErrorLine>{errorMessage(config.error)}</ErrorLine> : null}
        {save.error ? <ErrorLine>{errorMessage(save.error)}</ErrorLine> : null}
        <p className="text-[12px] text-tx3">
          {'Change it any time in '}
          <Link to="/settings/notifications" className="text-blue hover:underline">
            Settings › Notifications
          </Link>
          .
        </p>
      </div>
    </Dialog>
  );
}
