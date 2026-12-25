/**
 * Workbench › Terminal (task 483, SPEC §14.1, DESIGN `WbTerminal` / `TerminalTabs` / `Terminal` / `ExtraKeyRow` /
 * `TerminalPhone`): the project's terminals (task 480) in tabs, a "New terminal" form (a live run's container or a
 * running container of the project; a card while no terminal is open, then behind "+ New terminal" beside the tabs,
 * VM-2809), and the terminal itself, as tall as the room left in the window — xterm.js on the always-dark terminal surface, attached
 * over the master's WebSocket. The node keeps the scrollback, so a reload or a dropped connection re-attaches with the
 * screen intact (reconnect banner with Retry now). A run's terminal is read-only until the run is taken over. Phones
 * get the extra key row (Esc, Tab, Ctrl toggle, Alt, arrows, PgUp/PgDn, Paste). xterm.js loads only on this tab.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, Node, Project, ProjectContainers, Run, Terminal } from '@vibem/shared';
import { Plus, RotateCw, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { FitAddon } from '@xterm/addon-fit';
import type { SearchAddon } from '@xterm/addon-search';
import type { Terminal as XTermInstance } from '@xterm/xterm';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { shortRun } from '../runs/model.js';
import { Card, EmptyState, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { copyText, readClipboard } from '../../ui/clipboard.js';
import { useFitHeight } from '../../ui/fitHeight.js';
import { Button, Dialog, Toggle } from '../controls.js';
import { useCatalogText } from '../../ui/simple.js';
import { MONO_AREA } from '../../ui/fields.js';
import { NoReadyNode } from '../NoReadyNode.js';
import { useProjectConfig } from '../settings/ProjectSettings.js';
import {
  attachUrl,
  chosenTarget,
  EXTRA_KEYS,
  finalClose,
  inputFrame,
  reconnectDelay,
  resizeFrame,
  shortContainer,
  shortTabLabel,
  targetHint,
  tabLabel,
  withCtrl,
} from './terminal-model.js';
import { WorkspaceBanner } from './WorkspaceHelpers.js';
import { rovingTabIndex } from '../../ui/ariaKeys.js';

/** Run events that change which run terminals exist or accept input (task 490). */
const RUN_STATE_EVENTS = new Set([
  'run.started',
  'run.takeover',
  'run.released',
  'run.ended',
  'run.idle',
  'run.wake_failed',
]);

export const terminalsKey = (projectId: string) => ['terminals', 'project', projectId] as const;

const SURFACE = '#0B0D10';
const SURFACE_TX = '#D7DBE0';

function useTerminals(project: Project) {
  return useQuery({
    queryKey: terminalsKey(project.id),
    queryFn: async () =>
      // The project's terminals and the node shells (they belong to no project).
      ((await api.ops.listTerminals({ query: { limit: 100 } })).items as Terminal[]).filter(
        (t) => t.project_id === project.id || t.kind === 'node',
      ),
    refetchInterval: 15_000,
    retry: false,
  });
}

export function TerminalPane({ project }: { project: Project }) {
  const words = useCatalogText();
  const qc = useQueryClient();
  const terminals = useTerminals(project);
  // Terminals that ended while shown stay as a tab with the reason until closed (task 490: a takeover stops the run's
  // container, and its terminal used to vanish without a word).
  const [ended, setEnded] = useState<Map<string, Terminal>>(() => new Map());
  const list = useMemo(() => {
    const live = terminals.data ?? [];
    const ids = new Set(live.map((t) => t.id));
    return [...live, ...[...ended.values()].filter((t) => !ids.has(t.id))];
  }, [terminals.data, ended]);
  const [chosen, setChosen] = useState<string | null>(null);
  // Opened from a run or container (`?run=`, `?container=&node=`): its terminal if there is one, else the form for it.
  const [params] = useSearchParams();
  const asked = askedTarget(params);
  const askedOpen = asked ? list.find((t) => isAsked(t, asked)) : undefined;
  const current = list.find((t) => t.id === chosen) ?? askedOpen ?? list[0] ?? null;
  const [form, setForm] = useState<boolean | null>(null);
  const formOpen = form ?? (asked !== null && !askedOpen);
  // The shown terminal left the list before its socket reported the end (a refetch won the race): keep it as ended.
  const shown = useRef<Terminal | null>(null);
  /** Tabs the owner closed: they never come back as ended. */
  const dismissed = useRef(new Set<string>());
  useEffect(() => {
    const last = shown.current;
    if (
      last &&
      terminals.data &&
      !terminals.data.some((t) => t.id === last.id) &&
      !ended.has(last.id) &&
      !dismissed.current.has(last.id)
    ) {
      setEnded((m) => new Map(m).set(last.id, last));
      setChosen(last.id);
    }
  }, [terminals.data, ended]);
  useEffect(() => {
    shown.current = current;
  });
  /** The terminal just opened: it takes the keyboard once, not again when its tab is chosen later (VM-2698). */
  const opened = useRef<string | null>(null);
  const takeFocus = useCallback((id: string) => {
    if (opened.current !== id) return false;
    opened.current = null;
    return true;
  }, []);
  /** A terminal just opened: in the list at once and selected (not after the next refetch, task 499). */
  const adopt = (t: Terminal) => {
    opened.current = t.id;
    qc.setQueryData<Terminal[]>(terminalsKey(project.id), (old) => [...(old ?? []).filter((x) => x.id !== t.id), t]);
    setChosen(t.id);
    setForm(false);
  };
  const forget = (id: string) => {
    dismissed.current.add(id);
    setEnded((m) => {
      if (!m.has(id)) return m;
      const next = new Map(m);
      next.delete(id);
      return next;
    });
  };
  const close = useMutation({
    mutationFn: (id: string) => {
      dismissed.current.add(id);
      return api.ops.closeTerminal({ params: { id } });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['terminals'] }),
  });
  const refresh = useCallback(() => void qc.invalidateQueries({ queryKey: ['terminals'] }), [qc]);
  const onEnded = useCallback(
    (t: Terminal) => {
      setEnded((m) => (m.has(t.id) ? m : new Map(m).set(t.id, t)));
      refresh();
    },
    [refresh],
  );
  useEventListener((e) => {
    if (e.project_id && e.project_id !== project.id) return;
    if (RUN_STATE_EVENTS.has(e.type)) {
      refresh();
      void qc.invalidateQueries({ queryKey: ['runs', 'terminal-targets', project.id] });
    }
  });
  const reopen = useMutation({
    mutationFn: async (run: string) =>
      (await api.ops.openTerminal({ body: { kind: 'run', run } as never })) as Terminal,
    onSuccess: (t, run) => {
      // The ended tabs of that run are replaced for good (the "shown" watcher would bring them back, task 499).
      for (const x of ended.values()) if (x.run_id === run) dismissed.current.add(x.id);
      if (shown.current?.run_id === run) dismissed.current.add(shown.current.id);
      setEnded((m) => {
        const next = new Map(m);
        for (const [id, x] of m) if (x.run_id === run) next.delete(id);
        return next;
      });
      adopt(t);
    },
    onSettled: () => refresh(),
  });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className={`grid min-w-0 gap-3 ${current ? '' : 'lg:grid-cols-[minmax(0,1fr)_280px]'}`}>
        <section data-fit-column className="flex h-fit min-w-0 flex-col" aria-label="Terminals">
          <div className="flex min-w-0 items-end gap-2">
            <div
              className="flex min-w-0 flex-1 items-end gap-1 overflow-x-auto"
              role="tablist"
              aria-label="Terminal sessions"
            >
              {list.map((t, i) => (
                <span
                  key={t.id}
                  className={`inline-flex h-8 max-w-[300px] min-w-[112px] flex-1 basis-0 max-md:min-w-[140px] items-center gap-1.5 rounded-t-md border border-b-0 pr-1 pl-2.5 text-[12px] max-md:h-10 ${
                    t === current ? 'border-[#2A303A] bg-[#0B0D10] text-[#E7E9EC]' : 'border-bd bg-s2 text-tx2'
                  }`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={t === current}
                    tabIndex={rovingTabIndex(list, i, (x) => x === current)}
                    onClick={() => setChosen(t.id)}
                    className="inline-flex min-w-0 flex-1 items-center gap-1.5"
                    title={`${tabLabel(t)} — ${t.container}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${ended.has(t.id) ? 'bg-tx3' : t.writable ? 'bg-green' : 'bg-yellow'}`}
                    />
                    {t.root ? <Pill tone="red">root</Pill> : null}
                    <span className="min-w-0 truncate max-md:hidden">{tabLabel(t)}</span>
                    <span className="min-w-0 truncate md:hidden">{shortTabLabel(t)}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Close terminal ${tabLabel(t)}`}
                    onClick={() => (ended.has(t.id) ? forget(t.id) : close.mutate(t.id))}
                    disabled={close.isPending}
                    className="flex size-6 shrink-0 items-center justify-center rounded text-current opacity-70 hover:opacity-100 max-md:size-8"
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
            {current ? (
              <Button label="New terminal" className="mb-1 max-md:w-11 max-md:px-0" onClick={() => setForm(true)}>
                <Plus size={14} aria-hidden="true" />
                <span className="max-md:hidden">New terminal</span>
              </Button>
            ) : null}
          </div>
          {terminals.error ? (
            <QueryLoadError what="the terminals" q={terminals} />
          ) : !terminals.data ? (
            <Note>Loading…</Note>
          ) : current ? (
            <TerminalView
              key={current.id}
              terminal={current}
              project={project}
              ended={ended.has(current.id)}
              onEnded={onEnded}
              takeFocus={takeFocus}
              reopen={
                current.run_id && current.kind === 'run'
                  ? {
                      pending: reopen.isPending,
                      error: reopen.error ? errorMessage(reopen.error) : null,
                      go: () => reopen.mutate(current.run_id!),
                    }
                  : undefined
              }
            />
          ) : (
            <EmptyState title="No terminal open">
              {words('Terminals keep running on their node when you leave this page.')}
            </EmptyState>
          )}
          {close.error ? <Note tone="red">{errorMessage(close.error)}</Note> : null}
        </section>
        {current ? null : <NewTerminal project={project} onOpened={adopt} />}
        {current && formOpen ? <NewTerminal project={project} onOpened={adopt} onClose={() => setForm(false)} /> : null}
      </div>
    </div>
  );
}

type Target =
  | { kind: 'workspace'; project: string }
  | { kind: 'run'; run: string }
  | { kind: 'node'; node: string }
  | { kind: 'container'; container: string; node: string };

type Asked = { run: string } | { container: string; node: string };

/** The target a run page or container row links here with. */
function askedTarget(params: URLSearchParams): Asked | null {
  const run = params.get('run');
  if (run) return { run: run.toUpperCase() };
  const container = params.get('container');
  const node = params.get('node');
  return container && node ? { container, node } : null;
}

function isAsked(t: Terminal, asked: Asked): boolean {
  return 'run' in asked
    ? t.kind === 'run' && t.run_id === asked.run
    : t.kind === 'container' && t.container === asked.container && t.node_id === asked.node;
}

/** The form for a new terminal: a card, or a dialog when `onClose` is given (a terminal is open, VM-2809). */
function NewTerminal({
  project,
  onOpened,
  onClose,
}: {
  project: Project;
  onOpened: (t: Terminal) => void;
  onClose?: () => void;
}) {
  const words = useCatalogText();
  const qc = useQueryClient();
  const config = useProjectConfig(project.id);
  const [params] = useSearchParams();
  const runs = useQuery({
    // Under `runs`: run events refresh it (a run that went idle or ended leaves the list, task 492).
    queryKey: ['runs', 'terminal-targets', project.id],
    queryFn: async () => {
      const [running, idle] = await Promise.all(
        (['running', 'idle'] as const).map(
          async (status) =>
            (await api.ops.listRuns({ query: { project: project.id, status, limit: 20 } })).items as Run[],
        ),
      );
      return [...idle!, ...running!].filter((r) => r.node_id && r.runtime !== 'host');
    },
    refetchInterval: 30_000,
  });
  const nodes = useQuery({
    queryKey: ['nodes', 'terminal-targets'],
    queryFn: async () =>
      ((await api.ops.listNodes({ query: { limit: 100 } })).items as Node[]).filter((n) => n.status === 'ready'),
    staleTime: 30_000,
  });
  const containers = useQuery({
    queryKey: ['projects', project.id, 'terminal-containers'],
    queryFn: async () =>
      ((await api.ops.getProjectContainers({ params: { id: project.id } })) as ProjectContainers).containers.filter(
        // Runs and terminals have their own entries (a terminal's container is not a target, task 499).
        (c) => c.state === 'running' && c.kind !== 'run' && c.kind !== 'terminal',
      ),
    refetchInterval: 60_000,
  });
  const options = useMemo(() => {
    const out: { value: string; label: string; target: Target; takenOver?: boolean }[] = [
      {
        value: 'workspace',
        label: 'Workspace · new branch',
        target: { kind: 'workspace', project: project.id },
      },
    ];
    // Only targets on a ready node (VM-401): a run or container of an unreachable node cannot open a terminal.
    const ready = new Set((nodes.data ?? []).map((n) => n.id));
    for (const r of (runs.data ?? []).filter((x) => nodes.data === undefined || ready.has(x.node_id ?? ''))) {
      out.push({
        value: `run:${r.id}`,
        label: `${shortRun(r.id).replace(/^run/, 'Run')} · ${r.mode}${r.takeover ? ' · taken over' : ' · read-only'}`,
        target: { kind: 'run', run: r.id },
        takenOver: Boolean(r.takeover),
      });
    }
    for (const c of (containers.data ?? []).filter((x) => nodes.data === undefined || ready.has(x.node_id))) {
      out.push({
        value: `container:${c.node_id}:${c.name}`,
        label: `${shortContainer(c.name)} · ${c.node_name}`,
        target: { kind: 'container', container: c.name, node: c.node_id },
      });
    }
    for (const n of nodes.data ?? []) {
      out.push({
        value: `node:${n.id}`,
        label: `${words('Node shell')} · ${n.name} (audited)`,
        target: { kind: 'node', node: n.id },
      });
    }
    return out;
  }, [runs.data, containers.data, nodes.data, project.id, words]);
  const asked = askedTarget(params);
  const wanted = asked && ('run' in asked ? `run:${asked.run}` : `container:${asked.node}:${asked.container}`);
  const [choice, setChoice] = useState<{ value: string; label: string } | null>(null);
  // The run or container the page was linked with counts as chosen once it is in the list.
  const linked = choice === null && wanted ? options.find((o) => o.value === wanted) : undefined;
  if (linked) setChoice(linked);
  const { selected, gone } = chosenTarget(options, linked ?? choice);
  const workspace = selected?.target.kind === 'workspace';
  const noNode = nodes.data !== undefined && nodes.data.length === 0;
  // Workspace terminals (task 497): an optional provider account (locked while open) and a root shell.
  const [account, setAccount] = useState('');
  const [root, setRoot] = useState(false);
  const accounts = useQuery({
    queryKey: ['accounts', 'terminal-options'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    enabled: workspace,
    staleTime: 60_000,
  });
  const usable = (accounts.data ?? []).filter(
    (a) => a.allowed_projects.length === 0 || a.allowed_projects.includes(project.id),
  );
  const open = useMutation({
    mutationFn: async (target: Target) =>
      (await api.ops.openTerminal({
        body: {
          ...target,
          ...(target.kind === 'workspace' && account ? { account } : {}),
          ...(target.kind === 'workspace' && root ? { user: '0' } : {}),
        } as never,
      })) as Terminal,
    onSuccess: (t) => onOpened(t),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['terminals'] }),
  });
  const fields = (
    <>
      <label className="flex flex-col gap-1 text-[12px]">
        <span className="text-tx2">Where</span>
        <select
          aria-label="Terminal target"
          value={selected?.value ?? ''}
          onChange={(e) => setChoice(options.find((o) => o.value === e.target.value) ?? null)}
          disabled={options.length === 0}
          className="h-8 rounded-md border border-bd bg-s1 px-2 text-[12px] max-md:h-11"
        >
          {options.length === 0 ? <option value="">Nothing running</option> : null}
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {selected ? (
        <p className="-mt-1.5 text-[12px] text-tx3" data-testid="terminal-where">
          {targetHint(selected.target, {
            takenOver: selected.takenOver,
            merge: (config.data?.effective?.['terminal'] as { merge?: string } | undefined)?.merge,
          })}
        </p>
      ) : null}
      {gone ? (
        <p role="status" className="text-[12px] [overflow-wrap:anywhere] text-yellow">
          {gone}
        </p>
      ) : null}
      {workspace ? (
        <>
          <label className="flex flex-col gap-1 text-[12px]">
            <span className="text-tx2">Provider account</span>
            <select
              aria-label="Provider account"
              value={account}
              onChange={(e) => setAccount(e.target.value)}
              className="h-8 rounded-md border border-bd bg-s1 px-2 text-[12px] max-md:h-11"
            >
              <option value="">None</option>
              {usable.map((a) => (
                <option key={a.id} value={a.id}>{`${a.name} · ${a.provider}`}</option>
              ))}
            </select>
          </label>
          {account ? (
            <p className="text-[12px] text-tx3">
              The account is reserved for this terminal while it is open; runs that need it wait.
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="text-tx2">Root shell</span>
            {/* A normal switch: the danger style is for the Danger zone only (VM-710, DESIGN §4). */}
            <Toggle on={root} label="Root shell" onChange={setRoot} />
          </div>
        </>
      ) : null}
    </>
  );
  const notices = (
    <>
      {noNode ? <NoReadyNode>No node is ready: terminals open on a node.</NoReadyNode> : null}
      {open.error ? <Note tone="red">{errorMessage(open.error)}</Note> : null}
    </>
  );
  const submit = (
    <Button
      kind="primary"
      disabled={!selected || open.isPending || noNode}
      onClick={() => selected && open.mutate(selected.target)}
    >
      <Plus size={14} aria-hidden="true" />
      {open.isPending ? 'Opening…' : 'Open terminal'}
    </Button>
  );
  if (onClose) {
    return (
      <Dialog
        title="New terminal"
        onClose={onClose}
        actions={
          <>
            <Button onClick={onClose}>Cancel</Button>
            {submit}
          </>
        }
      >
        <div className="flex flex-col gap-2.5">
          {fields}
          {notices}
        </div>
      </Dialog>
    );
  }
  return (
    <Card className="flex h-fit flex-col gap-2.5 p-3">
      <span className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">New terminal</span>
      {/* The button right under the fields, why it is off under it (VM-2769). */}
      {fields}
      {submit}
      {notices}
    </Card>
  );
}

type Conn = 'connecting' | 'connected' | 'reconnecting' | 'ended';

/**
 * A new terminal takes the focus, so typing goes to its prompt and Enter does not press 'Open terminal' again
 * (VM-2698). Not on touch screens, where the on-screen keyboard would cover it, nor from a field in use by now.
 */
const mayFocus = () =>
  !window.matchMedia('(pointer: coarse)').matches && !document.activeElement?.matches('input, textarea, select');

/** Loaded on first use: xterm.js and its addons are a separate chunk. */
const loadXterm = () =>
  Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-search'),
    import('@xterm/xterm/css/xterm.css'),
  ]);

function TerminalView({
  terminal,
  project,
  ended: endedBefore,
  onEnded,
  takeFocus,
  reopen,
}: {
  terminal: Terminal;
  project: Project;
  /** It ended earlier (kept as a tab): no attach, just the reason. */
  ended: boolean;
  onEnded: (t: Terminal) => void;
  /** Whether this terminal was just opened and gets the keyboard; true once. */
  takeFocus: (id: string) => boolean;
  /** A run terminal can be opened again (a taken-over run gets a shell on its kept worktree, task 490). */
  reopen?: { pending: boolean; error: string | null; go: () => void };
}) {
  const words = useCatalogText();
  const box = useRef<HTMLDivElement | null>(null);
  const height = useFitHeight(box, true);
  const ws = useRef<WebSocket | null>(null);
  const xterm = useRef<{
    term: XTermInstance;
    fit: FitAddon;
    search: SearchAddon;
  } | null>(null);
  const [conn, setConn] = useState<Conn>(endedBefore ? 'ended' : 'connecting');
  const [attempt, setAttempt] = useState(0);
  const [size, setSize] = useState({ cols: terminal.cols, rows: terminal.rows });
  const [ctrl, setCtrl] = useState(false);
  const ctrlRef = useRef(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  /** Why the Paste key could not read the clipboard: its dialog is open. */
  const [pasteWhy, setPasteWhy] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const writable = useRef(terminal.writable);
  writable.current = terminal.writable;
  // The list is read every 15 s and answers with a new object each time (`last_used_at`, `clients`): the socket below
  // must not depend on it, or every read would cut the connection (VM-2673).
  const latest = useRef(terminal);
  latest.current = terminal;
  const attachPath = terminal.attach_path;

  const send = useCallback((data: string) => {
    if (!writable.current) return;
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(inputFrame(data));
  }, []);
  const sendTyped = useCallback(
    (data: string) => {
      if (ctrlRef.current) {
        const c = withCtrl(data);
        if (c !== null) {
          ctrlRef.current = false;
          setCtrl(false);
          send(c);
          return;
        }
      }
      send(data);
    },
    [send],
  );

  // xterm.js: created once per terminal.
  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | undefined;
    void loadXterm().then(
      ([{ Terminal: XTerm }, { FitAddon: Fit }, { SearchAddon: Search }]) => {
        if (disposed || !box.current) return;
        const term = new XTerm({
          fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace",
          fontSize: 12.5,
          lineHeight: 1.2,
          cursorBlink: true,
          scrollback: 5000,
          allowProposedApi: true,
          theme: { background: SURFACE, foreground: SURFACE_TX, cursor: '#FF8C42', selectionBackground: '#2A303A' },
        });
        const fit = new Fit();
        const search = new Search();
        term.loadAddon(fit);
        term.loadAddon(search);
        term.open(box.current);
        term.onData((d) => sendTyped(d));
        term.attachCustomKeyEventHandler((e) => {
          if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyF') {
            setSearching(true);
            return false;
          }
          if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
            const sel = term.getSelection();
            if (sel) void copyText(sel);
            return false;
          }
          return true;
        });
        xterm.current = { term, fit, search };
        const refit = () => {
          try {
            fit.fit();
          } catch {
            return;
          }
          setSize({ cols: term.cols, rows: term.rows });
          if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(resizeFrame(term.cols, term.rows));
        };
        observer = new ResizeObserver(() => refit());
        observer.observe(box.current);
        refit();
        if (takeFocus(latest.current.id) && mayFocus()) term.focus();
        setAttempt((a) => a + 1); // connect now that the terminal exists
      },
      (err: unknown) => setLoadError(errorMessage(err)),
    );
    return () => {
      disposed = true;
      observer?.disconnect();
      xterm.current?.term.dispose();
      xterm.current = null;
    };
  }, [sendTyped, takeFocus]);

  // The attach socket: (re)connects on every `attempt`; the node replays the scrollback, so the screen is reset first.
  useEffect(() => {
    const x = xterm.current;
    if (attempt === 0 || !x || endedBefore) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    const sock = new WebSocket(attachUrl(attachPath));
    sock.binaryType = 'arraybuffer';
    ws.current = sock;
    sock.onopen = () => {
      x.term.reset();
      setConn('connected');
      sock.send(resizeFrame(x.term.cols, x.term.rows));
    };
    sock.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) x.term.write(new Uint8Array(ev.data));
    };
    sock.onclose = (ev) => {
      if (ws.current === sock) ws.current = null;
      if (ended) return;
      if (finalClose(ev.code)) {
        setConn('ended');
        onEnded(latest.current);
        return;
      }
      setConn('reconnecting');
      retry = setTimeout(() => setAttempt((a) => a + 1), reconnectDelay(attempt));
    };
    return () => {
      ended = true;
      if (retry) clearTimeout(retry);
      sock.close();
    };
    // `attempt` drives reconnects; the path never changes for one terminal.
  }, [attempt, attachPath, endedBefore, onEnded]);

  useEffect(() => {
    const x = xterm.current;
    if (x) x.term.options.disableStdin = !terminal.writable;
  }, [terminal.writable, conn]);

  // As the browser's own paste: xterm marks it as pasted, so its lines wait at the prompt for Enter (VM-2699).
  const paste = (text: string) => xterm.current?.term.paste(text);
  const extraKey = (k: (typeof EXTRA_KEYS)[number][number]) => {
    if (k.kind === 'ctrl') {
      ctrlRef.current = !ctrlRef.current;
      setCtrl(ctrlRef.current);
    } else if (k.kind === 'paste') {
      // A read-only or ended terminal takes no text; the line above it says so.
      if (terminal.writable && conn !== 'ended') {
        void readClipboard().then((r) => ('text' in r ? paste(r.text) : setPasteWhy(r.why)));
      }
    } else if (k.send) sendTyped(k.send);
    xterm.current?.term.focus();
  };

  return (
    <div
      className="flex min-w-0 flex-col overflow-hidden rounded-b-md rounded-tr-md border border-[#2A303A]"
      style={{ background: SURFACE }}
    >
      {conn === 'reconnecting' ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-b border-[#2A303A] bg-[color-mix(in_srgb,#FF8C42_14%,#0B0D10)] px-3 py-1.5 text-[12px] text-[#FFB07A]"
        >
          <RotateCw size={13} aria-hidden="true" className="animate-spin" />
          <span className="min-w-0 flex-1">
            Reconnecting to {terminal.node_name}… {words('the scrollback is kept on the node, nothing is lost.')}
          </span>
          <button
            type="button"
            onClick={() => setAttempt((a) => a + 1)}
            className="h-7 rounded-md border border-[#2A303A] bg-[#1A1E24] px-2.5 text-[12px] text-[#E7E9EC] max-md:h-10"
          >
            Retry now
          </button>
        </div>
      ) : null}
      {conn === 'ended' ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-b border-[#2A303A] px-3 py-1.5 text-[12px] text-[#A9B1BD]"
        >
          <span className="min-w-0 flex-1">
            {reopen
              ? "The terminal ended: the run's container stopped (the run was taken over, went idle or ended). Open it again — a taken-over run gets a shell on its kept worktree."
              : 'The terminal ended (its shell exited or it was closed).'}
          </span>
          {reopen ? (
            <button
              type="button"
              onClick={reopen.go}
              disabled={reopen.pending}
              className="h-7 rounded-md border border-[#2A303A] bg-[#1A1E24] px-2.5 text-[12px] text-[#E7E9EC] max-md:h-10"
            >
              {reopen.pending ? 'Opening…' : 'Open again'}
            </button>
          ) : null}
          {reopen?.error ? <span className="w-full text-[#FF8A80]">{reopen.error}</span> : null}
        </div>
      ) : null}
      {terminal.kind === 'workspace' && conn !== 'ended' ? (
        <WorkspaceBanner terminal={terminal} project={project} />
      ) : null}
      {!terminal.writable && conn !== 'ended' ? (
        <div className="border-b border-[#2A303A] px-3 py-1.5 text-[12px] text-[#E9C46A]">
          Read-only — the run is still working. Take it over on the run page to type here; the terminal then reopens on
          the run&apos;s kept worktree.
        </div>
      ) : null}
      {searching ? (
        <form
          className="flex items-center gap-2 border-b border-[#2A303A] px-3 py-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            xterm.current?.search.findNext(query);
          }}
        >
          <Search size={13} aria-hidden="true" className="text-[#8B94A1]" />
          <input
            autoFocus
            aria-label="Search the terminal"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              xterm.current?.search.findNext(e.target.value, { incremental: true });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setSearching(false);
                xterm.current?.term.focus();
              }
            }}
            className="h-7 min-w-0 flex-1 rounded border border-[#2A303A] bg-[#14171C] px-2 font-mono text-[12px] text-[#E7E9EC]"
          />
          <button
            type="button"
            aria-label="Close search"
            onClick={() => setSearching(false)}
            className="flex size-7 items-center justify-center text-[#A9B1BD]"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </form>
      ) : null}
      {pasteWhy ? (
        <PasteDialog
          why={pasteWhy}
          connected={conn === 'connected'}
          onPaste={(text) => {
            setPasteWhy(null);
            paste(text);
          }}
          onClose={() => setPasteWhy(null)}
        />
      ) : null}
      {loadError ? <Note tone="red">{loadError}</Note> : null}
      <div
        ref={box}
        aria-label={`Terminal ${tabLabel(terminal)}`}
        className="h-[46vh] min-w-0 overflow-hidden px-2 pt-2"
        style={height ? { height: height.px } : undefined}
      />
      <div className="md:hidden" role="toolbar" aria-label="Extra keys">
        {EXTRA_KEYS.map((row, i) => (
          <div key={i} className="flex gap-1 px-1 pt-1 last:pb-1">
            {row.map((k) => (
              <button
                key={k.label}
                type="button"
                aria-label={k.aria}
                aria-pressed={k.kind === 'ctrl' ? ctrl : undefined}
                onClick={() => extraKey(k)}
                className={`h-11 min-w-0 flex-1 rounded-lg border font-mono text-[12px] font-semibold ${
                  k.kind === 'ctrl' && ctrl
                    ? 'border-transparent bg-ac text-ac-tx'
                    : 'border-[#2A303A] bg-[#1A1E24] text-[#E7E9EC]'
                }`}
              >
                {k.label}
              </button>
            ))}
          </div>
        ))}
      </div>
      {/* The dark theme's tones in both themes: the bar is always dark (VM-2809). */}
      <div className="vm-dark flex items-center gap-x-3 border-t border-[#2A303A] px-3 py-1 font-mono text-[11px] text-[#8B94A1]">
        <span className="min-w-0 flex-1 truncate" title={terminal.branch ?? terminal.container}>
          {terminal.branch ? `branch ${terminal.branch}` : terminal.container}
        </span>
        <span>{`${size.cols}×${size.rows}`}</span>
        <ConnPill conn={conn} />
        <span className="shrink-0 max-lg:hidden">Ctrl+Shift+F search</span>
        <span className="shrink-0 max-lg:hidden">Ctrl+Shift+C copy</span>
      </div>
    </div>
  );
}

/** The Paste key without a readable clipboard (VM-2999): a field to paste into by hand; its text goes to the terminal. */
export function PasteDialog({
  why,
  connected,
  onPaste,
  onClose,
}: {
  why: string;
  /** Text sent while the terminal is away would be lost. */
  connected: boolean;
  onPaste: (text: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  return (
    <Dialog
      title="Paste into the terminal"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!text || !connected} onClick={() => onPaste(text)}>
            Paste
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 text-[13px] text-tx2">
        <p>{why} Paste the text here instead: touch and hold the field, then choose Paste.</p>
        <textarea
          autoFocus
          aria-label="Text to paste"
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className={MONO_AREA}
        />
        {connected ? null : <p role="status">The terminal is not connected. Paste works again when it is.</p>}
      </div>
    </Dialog>
  );
}

function ConnPill({ conn }: { conn: Conn }) {
  if (conn === 'connected') return <Pill tone="green">connected</Pill>;
  if (conn === 'ended') return <Pill tone="gray">ended</Pill>;
  if (conn === 'reconnecting') return <Pill tone="ac">reconnecting</Pill>;
  return <Pill tone="gray">connecting</Pill>;
}
