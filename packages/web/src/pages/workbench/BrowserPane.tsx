/**
 * Workbench › Browser (task 166, SPEC §14.1, DESIGN `WbBrowser` / `BrowserFrame`): the project's built-in browser
 * session (task 165) live in the UI. Session select with node · memory · idle line, Open / Close; the agent-activity
 * banner with **Take control** / **Hand back**; page tabs (+ new tab), back / forward / reload, the URL bar, quick
 * links (environment URLs) and Screenshot (an artifact of the running run of the project, else a download). The
 * live view is a CDP screencast (`Page.startScreencast`) through the master's proxy; while the owner has control,
 * clicks, wheel and keys are forwarded with `Input.dispatch*`. Agents attached to the same browser keep working
 * (they see the owner's changes); the view only watches until the owner takes control.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Artifact, BrowserSession, Environment, Project, Run } from '@vibem/shared';
import { ArrowLeft, ArrowRight, Camera, Plus, RotateCw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { EmptyState, Note, Pill } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { NoReadyNode, useHasReadyNode } from '../NoReadyNode.js';
import { liveRunsQuery } from '../chats/ChatsPage.js';
import {
  buttonName,
  CdpSession,
  cdpHttp,
  keyEventParams,
  modifiers,
  normalizeUrl,
  pageTargets,
  stableTabs,
  targetSocketUrl,
  toPagePoint,
  type CdpTarget,
  type FrameMetadata,
} from './cdp.js';

export const browsersKey = (projectId: string) => ['browsers', 'project', projectId] as const;

const AGENT_MODES = new Set(['dev', 'test', 'merge', 'chat', 'controller']);

export function BrowserPane({ project }: { project: Project }) {
  const qc = useQueryClient();
  const sessions = useQuery({
    queryKey: browsersKey(project.id),
    queryFn: async () =>
      (await api.ops.listBrowsers({ query: { filter: { project_id: project.id }, limit: 20 } }))
        .items as BrowserSession[],
    refetchInterval: 30_000,
    retry: false,
  });
  const list = sessions.data ?? [];
  const [chosen, setChosen] = useState<string | null>(null);
  const session = list.find((s) => s.id === chosen) ?? list[0] ?? null;
  const hasNode = useHasReadyNode();
  const open = useMutation({
    mutationFn: () => api.ops.openBrowser({ params: { id: project.id }, body: {} }) as Promise<BrowserSession>,
    onSuccess: (s) => setChosen(s.id),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['browsers'] }),
  });
  const close = useMutation({
    mutationFn: (id: string) => api.ops.closeBrowser({ params: { id } }),
    onSettled: () => {
      setChosen(null);
      void qc.invalidateQueries({ queryKey: ['browsers'] });
    },
  });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {list.length > 1 ? (
          <label className="flex items-center gap-1.5 text-[12px]">
            <span className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">Session</span>
            <select
              aria-label="Browser session"
              value={session?.id ?? ''}
              onChange={(e) => setChosen(e.target.value)}
              className="h-8 rounded-md border border-bd bg-s1 px-2 text-[12px] max-md:h-11"
            >
              {list.map((s) => (
                <option key={s.id} value={s.id}>{`${s.node_name} · ${s.id.slice(-6).toLowerCase()}`}</option>
              ))}
            </select>
          </label>
        ) : null}
        {session ? (
          <span className="min-w-0 truncate font-mono text-[12px] text-tx3" title={session.browser ?? undefined}>
            {[
              session.node_name,
              session.browser?.replace(/^HeadlessChrome/, 'chromium') ?? 'chromium',
              `${session.memory_mb} MB`,
              session.persistent ? 'persistent profile' : 'fresh profile',
              `idle timeout ${session.idle_minutes} min`,
            ].join(' · ')}
          </span>
        ) : null}
        <span className="flex-1" />
        {session ? (
          <Button kind="danger" disabled={close.isPending} onClick={() => close.mutate(session.id)}>
            <X size={14} aria-hidden="true" />
            Close browser
          </Button>
        ) : null}
        <Button
          kind={session ? 'secondary' : 'primary'}
          disabled={open.isPending || hasNode === false}
          onClick={() => open.mutate()}
        >
          <Plus size={14} aria-hidden="true" />
          {open.isPending ? 'Starting…' : session ? 'Another browser' : 'Open browser'}
        </Button>
      </div>
      {hasNode === false ? <NoReadyNode>No node is ready: browser sessions run on a node.</NoReadyNode> : null}
      {open.error ? <Note tone="red">{errorMessage(open.error)}</Note> : null}
      {close.error ? <Note tone="red">{errorMessage(close.error)}</Note> : null}
      {sessions.error ? (
        <Note tone="red">{errorMessage(sessions.error)}</Note>
      ) : !sessions.data ? (
        <Note>Loading…</Note>
      ) : session ? (
        <BrowserFrame key={session.id} project={project} session={session} />
      ) : (
        <EmptyState title="No browser open">
          Open a headless Chromium on a node for this project. Runs that start while it is open use it through their
          Playwright MCP, so you can watch them here and take control.
        </EmptyState>
      )}
    </div>
  );
}

type Status = 'connecting' | 'live' | 'closed' | 'error';

function BrowserFrame({ project, session }: { project: Project; session: BrowserSession }) {
  const qc = useQueryClient();
  const [targets, setTargets] = useState<CdpTarget[]>([]);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [editingUrl, setEditingUrl] = useState(false);
  const [control, setControl] = useState(false);
  const [shot, setShot] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const cdp = useRef<CdpSession | null>(null);
  const meta = useRef<FrameMetadata>({ deviceWidth: 0, deviceHeight: 0 });
  const img = useRef<HTMLImageElement | null>(null);
  const lastMove = useRef(0);

  const live = useQuery({
    queryKey: ['runs', 'live', project.id],
    queryFn: async () => (await api.ops.listRuns({ query: liveRunsQuery(project.id) })).items as Run[],
    refetchInterval: 15_000,
  });
  const agents = (live.data ?? []).filter((r) => AGENT_MODES.has(r.mode));
  const envs = useQuery({
    queryKey: ['environments', project.id],
    queryFn: async () =>
      (await api.ops.listEnvironments({ params: { id: project.id }, query: { limit: 100 } as never }))
        .items as Environment[],
  });
  const links = (envs.data ?? []).filter((e) => e.url).map((e) => ({ label: `env ${e.name}`, url: e.url! }));

  const tabOrder = useRef<string[]>([]);
  const loadTargets = useCallback(async () => {
    const res = await fetch(cdpHttp(session.cdp_path, '/json/list'), { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`the browser did not answer (${res.status})`);
    const pages = stableTabs(tabOrder.current, pageTargets((await res.json()) as CdpTarget[]));
    setTargets(pages);
    return pages;
  }, [session.cdp_path]);

  // First load: pick the first page target.
  useEffect(() => {
    let gone = false;
    loadTargets()
      .then((pages) => {
        if (!gone) setTargetId((cur) => cur ?? pages[0]?.id ?? null);
      })
      .catch((err: unknown) => {
        if (!gone) {
          setStatus('error');
          setError(errorMessage(err));
        }
      });
    return () => {
      gone = true;
    };
  }, [loadTargets]);

  // Titles and tabs opened by the page or an agent: refresh the list while the view is live.
  useEffect(() => {
    if (status !== 'live') return;
    const t = setInterval(() => void loadTargets().catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [status, loadTargets]);

  // One CDP connection per selected page: screencast in, URL updates.
  // Depends on the selected id only: refreshed target lists (titles) must not reconnect.
  const known = targets.some((t) => t.id === targetId);
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  useEffect(() => {
    const target = targetsRef.current.find((t) => t.id === targetId);
    if (!target) return;
    setStatus('connecting');
    setError(null);
    setFrame(null);
    setUrl(target.url);
    const socket = new WebSocket(targetSocketUrl(target, session.cdp_path, window.location));
    const s = new CdpSession(socket);
    cdp.current = s;
    s.onClose = () => setStatus((st) => (st === 'error' ? st : 'closed'));
    s.on('Page.screencastFrame', (p) => {
      meta.current = p.metadata as FrameMetadata;
      setFrame(`data:image/jpeg;base64,${String(p.data)}`);
      setStatus('live');
      s.post('Page.screencastFrameAck', { sessionId: p.sessionId });
    });
    s.on('Page.frameNavigated', (p) => {
      const f = p.frame as { parentId?: string; url: string };
      if (!f.parentId) {
        setUrl(f.url);
        void loadTargets().catch(() => undefined);
      }
    });
    (async () => {
      await s.send('Page.enable');
      await s.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1600, maxHeight: 1200 });
    })().catch((err: unknown) => {
      setStatus('error');
      setError(errorMessage(err));
    });
    return () => {
      s.close();
      if (cdp.current === s) cdp.current = null;
    };
  }, [targetId, known, attempt, session.cdp_path, loadTargets]);

  const navigate = (raw: string) => {
    const to = normalizeUrl(raw);
    if (!to) {
      setError(`not a URL: ${raw}`);
      return;
    }
    setError(null);
    setEditingUrl(false);
    cdp.current?.send('Page.navigate', { url: to }).catch((err: unknown) => setError(errorMessage(err)));
  };
  const history = async (step: -1 | 1) => {
    const s = cdp.current;
    if (!s) return;
    const h = await s.send<{ currentIndex: number; entries: { id: number }[] }>('Page.getNavigationHistory');
    const entry = h.entries[h.currentIndex + step];
    if (entry) await s.send('Page.navigateToHistoryEntry', { entryId: entry.id });
  };
  const newTab = async () => {
    const res = await fetch(cdpHttp(session.cdp_path, '/json/new?about:blank'), {
      method: 'PUT',
      credentials: 'same-origin',
    });
    if (!res.ok) {
      setError(`could not open a tab (${res.status})`);
      return;
    }
    const t = (await res.json()) as CdpTarget;
    await loadTargets();
    setTargetId(t.id);
  };
  const closeTab = async (id: string) => {
    await fetch(cdpHttp(session.cdp_path, `/json/close/${encodeURIComponent(id)}`), { credentials: 'same-origin' });
    const pages = await loadTargets();
    if (id === targetId) setTargetId(pages[0]?.id ?? null);
  };
  const selectTab = (id: string) => {
    void fetch(cdpHttp(session.cdp_path, `/json/activate/${encodeURIComponent(id)}`), { credentials: 'same-origin' });
    setTargetId(id);
  };

  const screenshot = useMutation({
    mutationFn: async () => {
      const s = cdp.current;
      if (!s) throw new Error('not connected');
      const { data } = await s.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const name = `browser-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
      const run = agents[0];
      if (!run) {
        // No run to attach it to: a download.
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        a.download = name;
        a.click();
        URL.revokeObjectURL(a.href);
        return `Downloaded ${name} (no running run to attach it to).`;
      }
      const res = await fetch(
        `/api/v1/runs/${encodeURIComponent(run.id)}/artifacts?name=${encodeURIComponent(name)}&kind=screenshot`,
        { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'image/png' }, body: bytes },
      );
      if (!res.ok) throw new Error(`upload failed (${res.status})`);
      const art = (await res.json()) as Artifact;
      void qc.invalidateQueries({ queryKey: ['artifacts'] });
      return `Saved ${art.name} as an artifact of run ${run.id.slice(-8).toLowerCase()}.`;
    },
    onSuccess: setShot,
  });

  // Input forwarding (only while the owner has control).
  const point = (e: MouseEvent<HTMLElement>) => {
    const el = img.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return toPagePoint(
      e.clientX - r.left,
      e.clientY - r.top,
      { width: r.width, height: r.height },
      { width: el.naturalWidth, height: el.naturalHeight },
      meta.current,
    );
  };
  const mouse = (type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', e: MouseEvent<HTMLElement>) => {
    if (!control || !cdp.current) return;
    if (type === 'mouseMoved') {
      const now = Date.now();
      if (now - lastMove.current < 50) return;
      lastMove.current = now;
    }
    const p = point(e);
    if (!p) return;
    cdp.current.post('Input.dispatchMouseEvent', {
      type,
      ...p,
      button: type === 'mouseMoved' ? 'none' : buttonName(e.button),
      buttons: e.buttons,
      clickCount: type === 'mouseMoved' ? 0 : 1,
      modifiers: modifiers(e),
    });
  };
  const key = (type: 'keyDown' | 'keyUp', e: KeyboardEvent<HTMLElement>) => {
    if (!control || !cdp.current) return;
    e.preventDefault();
    cdp.current.post('Input.dispatchKeyEvent', keyEventParams(type, e));
  };
  // Wheel needs a non-passive listener to keep the page from scrolling.
  const view = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = view.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!control || !cdp.current || !img.current) return;
      e.preventDefault();
      const r = img.current.getBoundingClientRect();
      const p = toPagePoint(
        e.clientX - r.left,
        e.clientY - r.top,
        { width: r.width, height: r.height },
        { width: img.current.naturalWidth, height: img.current.naturalHeight },
        meta.current,
      );
      if (p)
        cdp.current.post('Input.dispatchMouseEvent', { type: 'mouseWheel', ...p, deltaX: e.deltaX, deltaY: e.deltaY });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [control]);

  const agentLine = agents.length
    ? `${agents.map((r) => `${r.mode} run ${r.id.slice(-8).toLowerCase()}`).join(', ')} may use this browser`
    : 'No agent run is active in this project';
  return (
    <div className="flex min-w-0 flex-col">
      <div
        className={`flex min-w-0 flex-wrap items-center gap-2 rounded-t-lg border border-b-0 px-3 py-2 text-[12px] ${
          control
            ? 'border-[color-mix(in_srgb,var(--blue)_40%,transparent)] bg-[color-mix(in_srgb,var(--blue)_12%,transparent)]'
            : agents.length
              ? 'border-[color-mix(in_srgb,var(--ac)_40%,transparent)] bg-[color-mix(in_srgb,var(--ac)_12%,transparent)]'
              : 'border-bd bg-s2'
        }`}
        role="status"
      >
        <span
          aria-hidden="true"
          className="size-2 shrink-0 rounded-full"
          style={{ background: control ? 'var(--blue)' : agents.length ? 'var(--ac)' : 'var(--tx3)' }}
        />
        <span className="min-w-0 flex-1">
          <b className="font-semibold">{control ? 'You are driving' : agents.length ? 'Agent activity' : 'Watching'}</b>
          <span className="text-tx2">
            {control ? ' · clicks, scrolling and keys go to the browser; agents see your changes' : ` · ${agentLine}`}
          </span>
        </span>
        <Button
          kind={control ? 'secondary' : 'primary'}
          onClick={() => setControl((c) => !c)}
          disabled={status !== 'live'}
        >
          {control ? 'Hand back' : 'Take control'}
        </Button>
      </div>
      <div className="flex min-w-0 flex-col overflow-hidden rounded-b-lg border border-bd bg-s1">
        <div
          className="flex min-w-0 items-end gap-1 overflow-x-auto bg-s2 px-2.5 pt-2"
          role="tablist"
          aria-label="Browser tabs"
        >
          {targets.map((t) => (
            <span
              key={t.id}
              className={`inline-flex h-8 max-w-[220px] min-w-0 shrink-0 items-center gap-1.5 rounded-t-md px-2.5 text-[12px] ${
                t.id === targetId ? 'bg-s1 font-semibold text-tx' : 'text-tx2 hover:bg-s3'
              }`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={t.id === targetId}
                onClick={() => selectTab(t.id)}
                className="min-w-0 truncate text-left"
                title={t.url}
              >
                {t.title || t.url || 'New tab'}
              </button>
              {targets.length > 1 ? (
                <button
                  type="button"
                  aria-label={`Close tab ${t.title || t.url}`}
                  onClick={() => void closeTab(t.id)}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-tx max-md:size-8"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </span>
          ))}
          <Button square label="New tab" onClick={() => void newTab()}>
            <Plus size={14} aria-hidden="true" />
          </Button>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-bd px-2.5 py-2">
          <Button square label="Back" onClick={() => void history(-1)} disabled={status !== 'live'}>
            <ArrowLeft size={14} aria-hidden="true" />
          </Button>
          <Button square label="Forward" onClick={() => void history(1)} disabled={status !== 'live'}>
            <ArrowRight size={14} aria-hidden="true" />
          </Button>
          <Button square label="Reload" onClick={() => cdp.current?.post('Page.reload')} disabled={status !== 'live'}>
            <RotateCw size={14} aria-hidden="true" />
          </Button>
          <form
            className="min-w-[160px] flex-1"
            onSubmit={(e) => {
              e.preventDefault();
              navigate(url);
            }}
          >
            <input
              aria-label="URL"
              value={url}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              onFocus={() => setEditingUrl(true)}
              onBlur={() => setEditingUrl(false)}
              onChange={(e) => setUrl(e.target.value)}
              className={`h-8 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 font-mono text-[12px] max-md:h-11 ${editingUrl ? '' : 'text-tx2'}`}
            />
          </form>
          {links.length ? (
            <select
              aria-label="Quick links"
              value=""
              onChange={(e) => e.target.value && navigate(e.target.value)}
              className="h-8 max-w-[190px] rounded-md border border-bd bg-s1 px-2 text-[12px] max-md:h-11"
            >
              <option value="">Quick links</option>
              {links.map((l) => (
                <option key={l.url} value={l.url}>{`${l.label} — ${l.url}`}</option>
              ))}
            </select>
          ) : null}
          <Button onClick={() => screenshot.mutate()} disabled={status !== 'live' || screenshot.isPending}>
            <Camera size={14} aria-hidden="true" />
            Screenshot
          </Button>
        </div>
        <div
          ref={view}
          tabIndex={control ? 0 : -1}
          aria-label="Live view of the remote browser"
          onKeyDown={(e) => key('keyDown', e)}
          onKeyUp={(e) => key('keyUp', e)}
          onMouseDown={(e) => {
            // No scroll on focus (task 451): the view is taller than the window, and a scroll here moved the page
            // under the pointer, so the first click landed elsewhere.
            e.currentTarget.focus({ preventScroll: true });
            mouse('mousePressed', e);
          }}
          onMouseUp={(e) => mouse('mouseReleased', e)}
          onMouseMove={(e) => mouse('mouseMoved', e)}
          onContextMenu={(e) => control && e.preventDefault()}
          onPaste={(e) => {
            // Pasted text (and text that arrives without key events) is inserted at the remote caret.
            const text = e.clipboardData.getData('text');
            if (!control || !text || !cdp.current) return;
            e.preventDefault();
            cdp.current.post('Input.insertText', { text });
          }}
          className={`relative flex items-start justify-center bg-[#0b0d10] outline-none ${frame ? '' : 'h-[min(60vh,600px)] min-h-[240px]'} ${
            control ? 'cursor-default ring-2 ring-blue ring-inset' : 'cursor-not-allowed'
          }`}
        >
          {frame ? (
            <img
              ref={img}
              src={frame}
              alt="Live view of the remote browser"
              draggable={false}
              className="block h-auto max-h-[75vh] w-full object-contain object-top select-none"
            />
          ) : (
            <span className="self-center px-4 text-center text-[13px] text-[#a9b1bd]">
              {status === 'error'
                ? 'No live view.'
                : status === 'closed'
                  ? 'The connection to the browser closed.'
                  : targets.length === 0 && targetId === null
                    ? 'Connecting…'
                    : 'Waiting for the first frame…'}
            </span>
          )}
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 pt-2 font-mono text-[11px] text-tx3">
        <span>
          {`CDP screencast · ${status}${meta.current.deviceWidth ? ` · ${Math.round(meta.current.deviceWidth)}×${Math.round(meta.current.deviceHeight)}` : ''}`}
        </span>
        <span>{control ? 'input: forwarded' : 'input: view only'}</span>
        {status === 'closed' ? (
          <button type="button" className="text-blue hover:underline" onClick={() => setAttempt((n) => n + 1)}>
            reconnect
          </button>
        ) : null}
      </div>
      {error ? <Note tone="red">{error}</Note> : null}
      {screenshot.error ? <Note tone="red">{errorMessage(screenshot.error)}</Note> : null}
      {shot ? (
        <Note tone="green">
          {shot} {agents.length ? <Pill tone="tx3">artifacts on the run page</Pill> : null}
        </Note>
      ) : null}
    </div>
  );
}
