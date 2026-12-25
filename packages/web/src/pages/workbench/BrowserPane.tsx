/**
 * Workbench › Browser (task 166, SPEC §14.1, DESIGN `WbBrowser` / `BrowserFrame`): the project's built-in browser
 * session (task 165) live in the UI. One bar over the page (VM-2809): the agent activity, the node's name with the
 * technical facts behind an info icon, **Take control** / **Hand back**, Full screen (a phone reads the page at its real
 * size there), Screenshot (an artifact of the running run of the project, else a download) and a menu with Another
 * browser and Close browser; below it page tabs (+ new tab), back / forward / reload and the URL bar. The page fills
 * the room left in the window. The
 * live view is a CDP screencast (`Page.startScreencast`) through the master's proxy; while the owner has control,
 * clicks, wheel and keys are forwarded with `Input.dispatch*`. Agents attached to the same browser keep working
 * (they see the owner's changes); the view only watches until the owner takes control.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Artifact, BrowserSession, Project, Run } from '@vibem/shared';
import { ArrowLeft, ArrowRight, Camera, Info, Maximize2, Plus, RotateCw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { EmptyState, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { ENTITY_HIT, ENTITY_TRUNCATE, EntityLink } from '../../ui/EntityLink.js';
import { useFitHeight } from '../../ui/fitHeight.js';
import { Button } from '../controls.js';
import { SessionMenu } from '../controller/SessionMenu.js';
import { NoReadyNode, useHasReadyNode } from '../NoReadyNode.js';
import { liveRunsQuery } from '../chats/ChatsPage.js';
import {
  buttonName,
  CdpSession,
  cdpHttp,
  clickCount,
  isPasteShortcut,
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
import { rovingTabIndex } from '../../ui/ariaKeys.js';
import { BAR_INPUT } from '../../ui/fields.js';

export const browsersKey = (projectId: string) => ['browsers', 'project', projectId] as const;

const AGENT_MODES = new Set(['dev', 'test', 'merge', 'chat', 'controller']);

const sessionName = (s: BrowserSession) => `${s.node_name} · ${s.id.slice(-6).toLowerCase()}`;
const nameOf = (list: readonly BrowserSession[], id: string | undefined) => {
  const s = list.find((x) => x.id === id);
  return s ? sessionName(s) : 'the browser';
};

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
    // Only a closed session is left; after a failure the next press must try the same one again (VM-2666).
    onSuccess: (_, id) => setChosen((cur) => (cur === id ? null : cur)),
    onError: (_, id) => setChosen((cur) => cur ?? id),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['browsers'] }),
  });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {session && hasNode === false ? (
        <NoReadyNode>No node is ready: browser sessions run on a node.</NoReadyNode>
      ) : null}
      {open.error ? <Note tone="red">{errorMessage(open.error)}</Note> : null}
      {close.error ? (
        <Note tone="red">{`Could not close ${nameOf(list, close.variables)}: ${errorMessage(close.error)}`}</Note>
      ) : null}
      {sessions.error ? (
        <QueryLoadError what="the browser sessions" q={sessions} />
      ) : !sessions.data ? (
        <Note>Loading…</Note>
      ) : session ? (
        <BrowserFrame
          key={session.id}
          project={project}
          session={session}
          node={
            list.length > 1 ? (
              <select
                aria-label="Browser session"
                value={session.id}
                onChange={(e) => setChosen(e.target.value)}
                className="h-8 max-w-[200px] min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] max-md:h-11"
              >
                {list.map((s) => (
                  <option key={s.id} value={s.id}>
                    {sessionName(s)}
                  </option>
                ))}
              </select>
            ) : (
              <span className={`${ENTITY_TRUNCATE} text-tx2`}>
                <EntityLink to={{ kind: 'node', id: session.node_id }} className={ENTITY_HIT}>
                  {session.node_name}
                </EntityLink>
              </span>
            )
          }
          menu={
            <SessionMenu
              label="Browser actions"
              items={[
                {
                  label: open.isPending ? 'Starting…' : 'Another browser',
                  icon: <Plus size={14} />,
                  hint: 'Opens a second one beside this one',
                  disabled: open.isPending || hasNode === false,
                  onSelect: () => open.mutate(),
                },
                {
                  label: 'Close browser',
                  icon: <X size={14} />,
                  hint: 'Ends it on the node, with its tabs',
                  disabled: close.isPending,
                  danger: true,
                  onSelect: () => close.mutate(session.id),
                },
              ]}
            />
          }
        />
      ) : (
        <EmptyState title="No browser open">
          {/* One box (VM-2769): the button once a node is ready, else what is wrong with the nodes. */}
          {hasNode === false ? (
            <NoReadyNode plain>No node has joined yet.</NoReadyNode>
          ) : (
            <>
              <p className="mb-3">Runs that start while it is open use it too: watch them here and take control.</p>
              <Button kind="primary" disabled={open.isPending} onClick={() => open.mutate()}>
                <Plus size={14} aria-hidden="true" />
                {open.isPending ? 'Starting…' : 'Open browser'}
              </Button>
            </>
          )}
        </EmptyState>
      )}
    </div>
  );
}

type Status = 'connecting' | 'live' | 'closed' | 'error';

function BrowserFrame({
  project,
  session,
  node,
  menu,
}: {
  project: Project;
  session: BrowserSession;
  /** The node's name, or the choice between several sessions. */
  node: ReactNode;
  /** The rare actions: Another browser, Close browser. */
  menu: ReactNode;
}) {
  const qc = useQueryClient();
  const [targets, setTargets] = useState<CdpTarget[]>([]);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  // What the owner types into the address field, until it is sent or the field is left; the page may move on (VM-2665).
  const [typedUrl, setTypedUrl] = useState<string | null>(null);
  const [editingUrl, setEditingUrl] = useState(false);
  const [control, setControl] = useState(false);
  // The connection ended while the owner was driving (VM-2667).
  const [lostControl, setLostControl] = useState(false);
  const [full, setFull] = useState(false);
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

  const tabOrder = useRef<string[]>([]);
  const loadTargets = useCallback(async () => {
    const res = await fetch(cdpHttp(session.cdp_path, '/json/list'), { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`the browser did not answer (${res.status})`);
    const pages = stableTabs(tabOrder.current, pageTargets((await res.json()) as CdpTarget[]));
    setTargets(pages);
    return pages;
  }, [session.cdp_path]);

  // First load and every reconnect: keep the tab, else pick the first page target.
  useEffect(() => {
    let gone = false;
    loadTargets()
      .then((pages) => {
        if (!gone) setTargetId((cur) => (pages.some((t) => t.id === cur) ? cur : (pages[0]?.id ?? null)));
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
  }, [loadTargets, attempt]);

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
      if (cdp.current !== s) return;
      setStatus('error');
      setError(errorMessage(err));
    });
    return () => {
      // Replaced (another tab, a reconnect): its end says nothing about the new connection.
      s.onClose = null;
      s.close();
      if (cdp.current === s) cdp.current = null;
    };
  }, [targetId, known, attempt, session.cdp_path, loadTargets]);

  // Nothing is forwarded without a connection, and a new one starts by watching (VM-2667).
  const down = status === 'closed' || status === 'error';
  useEffect(() => {
    if (!down || !control) return;
    setControl(false);
    setLostControl(true);
  }, [down, control]);
  useEffect(() => {
    if (status === 'live') setLostControl(false);
  }, [status]);
  const reconnect = () => {
    setError(null);
    setStatus('connecting');
    setAttempt((n) => n + 1);
  };

  const navigate = (raw: string) => {
    const to = normalizeUrl(raw);
    if (!to) {
      setError(`not a URL: ${raw}`);
      return;
    }
    setError(null);
    setEditingUrl(false);
    setUrl(to);
    setTypedUrl(null);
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
      clickCount: clickCount(type, e.detail),
      modifiers: modifiers(e),
    });
  };
  const key = (type: 'keyDown' | 'keyUp', e: KeyboardEvent<HTMLElement>) => {
    if (!control || !cdp.current) return;
    // Left to this browser, which then fires `paste` (below). Not forwarded: the remote browser would paste its own
    // clipboard on top.
    if (isPasteShortcut(e)) return;
    e.preventDefault();
    cdp.current.post('Input.dispatchKeyEvent', keyEventParams(type, e));
  };
  // Wheel needs a non-passive listener to keep the page from scrolling.
  const view = useRef<HTMLDivElement | null>(null);
  const height = useFitHeight(view, !full);
  useEffect(() => {
    // While the owner drives, Escape goes to the page.
    if (!full || control) return;
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setFull(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full, control]);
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

  // Pasted text is inserted at the remote caret. Listens on the document: the view is not editable, so browsers may fire
  // `paste` at the body (or at an old selection) instead of the focused view.
  useEffect(() => {
    if (!control) return;
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text');
      if (!text || !cdp.current || document.activeElement !== view.current) return;
      e.preventDefault();
      cdp.current.post('Input.insertText', { text });
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [control]);

  const agentLine = agents.length
    ? `${agents.map((r) => `${r.mode} run ${r.id.slice(-8).toLowerCase()}`).join(', ')} may use this browser`
    : 'No agent run is active in this project';
  const drive = (
    <Button
      kind={control ? 'secondary' : 'primary'}
      onClick={() => setControl((c) => !c)}
      disabled={status !== 'live'}
      className="max-md:flex-1 max-md:px-2"
    >
      {control ? 'Hand back' : 'Take control'}
    </Button>
  );
  const facts = [
    session.browser?.replace(/^HeadlessChrome/, 'chromium') ?? 'chromium',
    `${session.memory_mb} MB of memory`,
    session.persistent ? 'persistent profile' : 'fresh profile',
    `closes after ${session.idle_minutes} min without use`,
    `CDP screencast: ${status}${meta.current.deviceWidth ? `, ${Math.round(meta.current.deviceWidth)}×${Math.round(meta.current.deviceHeight)}` : ''}`,
    control ? 'input: forwarded' : 'input: view only',
  ];
  return (
    <div data-fit-column className="flex min-w-0 flex-col">
      <div
        className={`flex min-w-0 flex-wrap items-center gap-2 rounded-t-lg border border-b-0 px-3 py-2 text-[12px] ${
          control
            ? 'border-[color-mix(in_srgb,var(--blue)_40%,transparent)] bg-[color-mix(in_srgb,var(--blue)_12%,transparent)]'
            : agents.length
              ? 'border-[color-mix(in_srgb,var(--ac)_40%,transparent)] bg-[color-mix(in_srgb,var(--ac)_12%,transparent)]'
              : 'border-bd bg-s2'
        }`}
      >
        <span
          aria-hidden="true"
          className="size-2 shrink-0 rounded-full"
          style={{ background: control ? 'var(--blue)' : agents.length ? 'var(--ac)' : 'var(--tx3)' }}
        />
        <span className="min-w-0 flex-1" role="status">
          <b className="font-semibold">
            {down ? 'Not connected' : control ? 'You are driving' : agents.length ? 'Agent activity' : 'Watching'}
          </b>
          <span className="text-tx2">
            {control ? ' · clicks, scrolling and keys go to the browser; agents see your changes' : ` · ${agentLine}`}
          </span>
        </span>
        <span className="flex max-w-[45%] min-w-0 items-center gap-1.5">
          {node}
          <SessionMenu
            label="About this browser"
            icon={<Info size={15} aria-hidden="true" />}
            items={[]}
            footer={
              <ul className="flex flex-col gap-1 px-3 py-2 font-mono text-[11.5px] text-tx2">
                {facts.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            }
          />
        </span>
        <span className="flex items-center gap-2 max-md:w-full">
          {drive}
          <Button
            label="Full screen"
            title="Full screen"
            onClick={() => setFull(true)}
            disabled={!frame}
            className="max-md:flex-1 max-md:px-2 md:w-8 md:px-0"
          >
            <Maximize2 size={14} aria-hidden="true" />
            <span className="md:hidden">Full screen</span>
          </Button>
          <Button
            label="Screenshot"
            title="Screenshot"
            onClick={() => screenshot.mutate()}
            disabled={status !== 'live' || screenshot.isPending}
            className="max-md:w-11 max-md:px-0"
          >
            <Camera size={14} aria-hidden="true" />
            <span className="max-md:hidden">Screenshot</span>
          </Button>
          {menu}
        </span>
      </div>
      <div className="flex min-w-0 flex-col overflow-hidden rounded-b-lg border border-bd bg-s1">
        <div
          className="flex min-w-0 items-end gap-1 overflow-x-auto bg-s2 px-2.5 pt-2"
          role="tablist"
          aria-label="Browser tabs"
        >
          {targets.map((t, i) => (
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
                tabIndex={rovingTabIndex(targets, i, (x) => x.id === targetId)}
                onClick={() => selectTab(t.id)}
                className="min-w-0 truncate text-start"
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
              navigate(typedUrl ?? url);
            }}
          >
            <input
              aria-label="URL"
              value={typedUrl ?? url}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              onFocus={() => setEditingUrl(true)}
              onBlur={(e) => {
                setEditingUrl(false);
                // Another window has the focus: the field was not left.
                if (document.activeElement !== e.currentTarget) setTypedUrl(null);
              }}
              onChange={(e) => setTypedUrl(e.target.value)}
              className={`${BAR_INPUT} w-full font-mono ${editingUrl ? '' : 'text-tx2'}`}
            />
          </form>
        </div>
        {down ? (
          <p
            role={status === 'error' ? 'alert' : 'status'}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-bd px-3 py-2 text-[12px] text-tx2"
          >
            <span className={`min-w-0 break-words ${status === 'error' ? 'text-red' : ''}`}>
              {status === 'error'
                ? `Could not connect to the browser: ${error ?? 'no answer'}`
                : 'The connection to the browser closed.'}
              {lostControl ? ' You no longer have control: take it again once it is connected.' : ''}
            </span>
            <button type="button" className="text-blue hover:underline max-md:min-h-11" onClick={reconnect}>
              {status === 'error' ? 'Retry' : 'Reconnect'}
            </button>
          </p>
        ) : null}
        <div className={full ? 'fixed inset-0 z-50 flex flex-col bg-[#0b0d10]' : 'contents'}>
          {full ? (
            <div className="flex shrink-0 items-center gap-2 border-b border-bd bg-s1 px-3 py-2 text-[12px]">
              <span className="min-w-0 flex-1 truncate font-mono text-tx2">{url}</span>
              {down ? <Button onClick={reconnect}>Reconnect</Button> : drive}
              <Button label="Leave full screen" onClick={() => setFull(false)}>
                <X size={14} aria-hidden="true" /> Close
              </Button>
            </div>
          ) : null}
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
            onClick={() => {
              // A phone shows the page too small to read: a tap enlarges it.
              if (frame && !control && !full && matchMedia('(max-width: 767.98px)').matches) setFull(true);
            }}
            style={!full && !frame && height ? { height: height.px } : undefined}
            className={`relative flex bg-[#0b0d10] outline-none ${
              full ? 'min-h-0 flex-1 items-start overflow-auto' : 'items-start justify-center'
            } ${control ? 'cursor-default ring-2 ring-blue ring-inset' : 'cursor-not-allowed'}`}
          >
            {frame ? (
              <img
                ref={img}
                src={frame}
                alt="Live view of the remote browser"
                draggable={false}
                // Full screen: the page's real size on a phone (it scrolls), the whole page on a larger window.
                className={`block select-none ${
                  full
                    ? 'max-w-none shrink-0 md:size-full md:object-contain md:object-top'
                    : 'h-auto w-full object-contain object-top'
                }`}
                style={full ? undefined : { maxHeight: height ? height.px : '50vh' }}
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
      </div>
      {error && status !== 'error' ? <Note tone="red">{error}</Note> : null}
      {screenshot.error ? <Note tone="red">{errorMessage(screenshot.error)}</Note> : null}
      {shot ? (
        <Note tone="green">
          {shot} {agents.length ? <Pill tone="tx3">artifacts on the run page</Pill> : null}
        </Note>
      ) : null}
    </div>
  );
}
