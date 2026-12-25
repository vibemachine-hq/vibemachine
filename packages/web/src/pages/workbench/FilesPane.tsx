/**
 * Workbench · Files (task 168, SPEC §14.1, DESIGN `WbFiles`): repo + source selects (default branch, merge target,
 * live run worktrees with their uncommitted count, any ref), Diff vs the merge target, a `FileTree` with a name filter
 * and content search, and the file viewer. Read-only: everything comes from `GET /projects/:id/files/*`.
 */
import { useQuery } from '@tanstack/react-query';
import type { FilesDiff, FilesSearch, FilesTree, Node, Project, Repo, Run } from '@vibem/shared';
import { ChevronLeft, ChevronRight, File, FileDiff, Folder, FolderOpen, Search } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { DiffBlocks } from '../../transcript/Transcript.js';
import { Card, CardHeader, EmptyState, ErrorLine, Note, Pill, type Tone } from '../../ui/kit.js';
import { plural } from '../../ui/format.js';
import { plainTerm, useKitMode } from '../../ui/simple.js';
import { Button } from '../controls.js';
import { NoReadyNode } from '../NoReadyNode.js';
import { reposKey } from '../repos/ReposPage.js';
import { DiffImages, FileViewer } from './FileViewer.js';
import {
  ancestors,
  baseName,
  changedDirs,
  childrenOf,
  diffAnchor,
  diffBlocks,
  filesKey,
  filesParams,
  filterFiles,
  isImagePath,
  OTHER_REF,
  parseFilesState,
  shownRepo,
  sourceQuery,
  sourceValue,
  uncommitted,
  withDiff,
  type FilesState,
  type TreeEntry,
} from './model.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { BAR_INPUT } from '../../ui/fields.js';

const field = BAR_INPUT;

const STATUS_TONE: Record<string, Tone> = { A: 'green', M: 'teal', D: 'red', R: 'blue', '?': 'yellow' };

export function FilesPane({ project }: { project: Project }) {
  const node = plainTerm('node', useKitMode());
  const [params, setParams] = useLiveSearchParams();
  const state = parseFilesState(params);
  // Opening another file drops the line anchor of a search hit unless the patch sets one.
  const update = (patch: Partial<FilesState>, push = false) =>
    setParams(
      (prev) => filesParams({ ...parseFilesState(prev), ...('path' in patch ? { line: null } : {}), ...patch }),
      { replace: !push },
    );

  const repos = useQuery({
    queryKey: reposKey(project.id),
    queryFn: async () =>
      (await api.ops.listRepos({ params: { id: project.id }, query: { limit: 100 } as never })).items as Repo[],
  });
  const live = useQuery({
    queryKey: ['runs', 'live', project.id],
    queryFn: async () =>
      (
        await api.ops.listRuns({
          query: { project: project.id, limit: 50, filter: { status: 'starting,running' } } as never,
        })
      ).items as Run[],
    refetchInterval: 30_000,
  });
  const repo = shownRepo(repos.data ?? [], state.repo);
  // VM-694: the request names the repo the select shows, never the API's own default.
  const source = sourceQuery({ ...state, repo: repo?.name ?? state.repo });
  // Files come from a node's copy: with no node connected the master answers 409, which the browser logs as a failed
  // request — skip it and say so instead (task 526).
  const nodes = useQuery({
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    staleTime: 30_000,
  });
  const noNode = !!nodes.data && !nodes.data.some((n) => n.status !== 'unreachable');
  const tree = useQuery({
    queryKey: filesKey(project.id, 'tree', source),
    queryFn: () => api.ops.getFilesTree({ params: { id: project.id }, query: source as never }) as Promise<FilesTree>,
    retry: false,
    // No repo, no tree: skip the request instead of logging a 404 on every visit (task 392).
    enabled: !!repos.data && repos.data.length > 0 && !!nodes.data && !noNode,
  });
  const detailOpen = state.diff || state.path !== null;
  const base = state.base ?? repo?.merge_to ?? null;
  const diffQuery = { ...source, ...(state.base ? { base: state.base } : {}) };
  const diff = useQuery({
    queryKey: filesKey(project.id, 'diff', diffQuery),
    queryFn: () =>
      api.ops.getFilesDiff({ params: { id: project.id }, query: diffQuery as never }) as Promise<FilesDiff>,
    retry: false,
    enabled: state.diff && !!nodes.data && !noNode,
  });
  const changes = state.diff ? diff.data?.files : undefined;
  // The changed file jumped to last: marked in the tree and in the diff.
  const [jumped, setJumped] = useState<string | null>(null);
  const jump = (path: string) => {
    setJumped(path);
    jumpToDiff(path);
  };

  if (repos.data && repos.data.length === 0) {
    return (
      <EmptyState title="No repositories">
        Files show once the project has a repo.{' '}
        <Link
          className="text-blue hover:underline"
          to={`/projects/${encodeURIComponent(project.slug)}/settings?section=repos`}
        >
          Repos
        </Link>
      </EmptyState>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SourceBar
        noNode={noNode}
        state={state}
        repos={repos.data ?? []}
        repo={repo}
        runs={live.data ?? []}
        tree={tree.data}
        base={base}
        onChange={update}
      />
      {tree.data?.remote_head && tree.data.remote_head.sha !== tree.data.commit ? (
        <Note tone="yellow">
          {`Showing ${tree.data.commit.slice(0, 7)} from a node's copy; ${tree.data.remote_head.branch} on the remote is at ${tree.data.remote_head.sha.slice(0, 7)}. The copy updates on the node's next run of this project.`}
        </Note>
      ) : null}
      <div className="grid min-w-0 grid-cols-[minmax(240px,320px)_minmax(0,1fr)] items-start gap-3 max-lg:grid-cols-1">
        {/* Beside a long diff the tree stays in view: it jumps between the changed files (VM-2810). */}
        <Card
          className={`${detailOpen ? 'max-lg:hidden' : ''} ${state.diff ? 'lg:sticky lg:top-[calc(var(--vm-head,0px)-12px)]' : ''}`}
        >
          {noNode ? (
            // VM-619: the one next action — Add node without any node, else the node that is down.
            <div className="p-3">
              <NoReadyNode>No node is ready: files come from a node&apos;s copy of the repo.</NoReadyNode>
            </div>
          ) : tree.error ? (
            <div className="flex flex-col gap-2 px-4 py-3 text-[13px]">
              <ErrorLine>{errorMessage(tree.error)}</ErrorLine>
              <p className="text-tx3">
                Files come from a node&apos;s copy of the repo: a branch shows after the first run on a node, a run
                worktree while the run is active.
              </p>
            </div>
          ) : !tree.data ? (
            <Note>Loading files…</Note>
          ) : tree.data.no_copy ? (
            <p className="px-4 py-3 text-[13px] text-tx3">
              No node has a copy of this repo yet: a branch shows after the project&apos;s first run on a node, a run
              worktree while the run is active.
            </p>
          ) : (
            <TreePanel
              projectId={project.id}
              source={source}
              tree={tree.data}
              changes={changes}
              selected={state.diff ? jumped : state.path}
              onOpen={(path, line) => {
                if (line === undefined && changes?.some((f) => f.path === path)) jump(path);
                else update({ path, line: line ?? null, diff: false, compare: null }, true);
              }}
            />
          )}
        </Card>
        <div className="flex min-w-0 flex-col gap-2">
          {detailOpen ? (
            <button
              type="button"
              onClick={() => update({ path: null, diff: false, compare: null }, true)}
              className="inline-flex h-10 items-center gap-1 self-start text-[13px] text-tx2 lg:hidden"
            >
              {/* The project tabs' back link (VM-709): as on Memory and Chats. */}
              <ChevronLeft size={16} aria-hidden="true" />
              Files
            </button>
          ) : null}
          {state.diff && !noNode ? (
            <DiffPane
              projectId={project.id}
              source={source}
              diff={diff.data}
              error={diff.error}
              baseLabel={base}
              current={jumped}
              onJump={jump}
              onOpen={(path) => update({ path, diff: false }, true)}
            />
          ) : state.path ? (
            <FileViewer
              projectId={project.id}
              source={source}
              path={state.path}
              line={state.line}
              compare={state.compare}
              images={tree.data?.entries ?? []}
              onCompare={(compare) => update({ compare })}
            />
          ) : (
            <div className="max-lg:hidden">
              <EmptyState title="No file open">
                {noNode
                  ? `Files and the diff open here once a ${node} is ready.`
                  : 'Pick a file in the tree, search the contents, or show the diff against the merge target.'}
              </EmptyState>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Scrolls to a changed file's block in the diff and moves the keyboard there. */
function jumpToDiff(path: string) {
  const block = document.getElementById(diffAnchor(path));
  block?.scrollIntoView({ block: 'start' });
  block?.querySelector('button')?.focus({ preventScroll: true });
}

/** Why Diff is disabled without a node (VM-619). */
export const NO_NODE_DIFF = 'Needs a ready node: the diff comes from a node’s copy of the repo.';

/** A repo in the select: its name, plus its role unless the name already says it ("workspace", VM-619). */
export function repoOptionLabel(r: Pick<Repo, 'name' | 'role'>): string {
  return r.name === r.role ? r.name : `${r.name} (${r.role})`;
}

// ── source bar ──────────────────────────────────────────────────────────────────────────────────────────────────────

function SourceBar({
  noNode,
  state,
  repos,
  repo,
  runs,
  tree,
  base,
  onChange,
}: {
  /** No node can serve files (VM-619): the diff is disabled with the reason. */
  noNode: boolean;
  state: FilesState;
  repos: readonly Repo[];
  repo: Repo | null;
  runs: readonly Run[];
  tree: FilesTree | undefined;
  base: string | null;
  onChange: (patch: Partial<FilesState>, push?: boolean) => void;
}) {
  const [otherRef, setOtherRef] = useState(state.ref ?? '');
  // "Other ref…" is chosen but nothing opened yet: the URL cannot say so (VM-2579).
  const [typing, setTyping] = useState(false);
  // The URL follows a moment later: typing ends when the source changes, so the select never shows the old one between.
  useEffect(() => setTyping(false), [state.run, state.ref]);
  const show = (run: string | null, ref: string | null) => {
    if (run === state.run && ref === state.ref) setTyping(false);
    onChange({ run, ref, path: null, compare: null });
  };
  const branches = [...new Set([repo?.default_branch, repo?.merge_to].filter((b): b is string => !!b))];
  const value = sourceValue(state, branches, typing);
  const changes = state.run && tree ? uncommitted(tree.entries) : 0;
  const applyRef = (e: FormEvent) => {
    e.preventDefault();
    show(null, otherRef.trim() || null);
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <select
        aria-label="Repository"
        value={repo?.name ?? ''}
        onChange={(e) => onChange({ repo: e.target.value || null, path: null, compare: null, base: null })}
        title={repo ? repoOptionLabel(repo) : undefined}
        // A long repo name ends in an ellipsis; on phones the two selects share the row (VM-710).
        className={`${field} max-w-[220px] truncate pr-7 max-md:max-w-[calc(50%-4px)]`}
      >
        {repos.length === 0 ? <option value="">workspace</option> : null}
        {repos.map((r) => (
          <option key={r.id} value={r.name}>
            {repoOptionLabel(r)}
          </option>
        ))}
      </select>
      <select
        aria-label="Source"
        value={value}
        onChange={(e) => {
          const v = e.target.value;
          if (v === OTHER_REF) setTyping(true);
          else if (v.startsWith('run:')) show(v.slice(4), null);
          else show(null, v || null);
        }}
        className={`${field} max-w-[280px] truncate pr-7 max-md:max-w-[calc(50%-4px)]`}
      >
        <option value="">{repo ? `${repo.default_branch} (default)` : 'Default branch'}</option>
        {branches
          .filter((b) => b !== repo?.default_branch)
          .map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        {runs.map((r) => (
          <option key={r.id} value={`run:${r.id}`}>
            {`live run ${r.id.slice(-8).toLowerCase()} · ${r.mode}`}
          </option>
        ))}
        <option value={OTHER_REF}>Other ref…</option>
      </select>
      {value === OTHER_REF ? (
        <form onSubmit={applyRef} className="flex items-center gap-2">
          <input
            aria-label="Ref"
            value={otherRef}
            autoFocus={typing}
            onChange={(e) => setOtherRef(e.target.value)}
            placeholder="vibem/run-…, tag or commit"
            className={`${field} w-56 font-mono`}
          />
          <Button type="submit">Open</Button>
        </form>
      ) : null}
      {state.run ? <Pill tone={changes ? 'yellow' : 'tx3'}>{`${changes} uncommitted`}</Pill> : null}
      {tree ? (
        <span className="font-mono text-[11px] text-tx3" title={tree.commit}>
          {tree.commit.slice(0, 7)}
        </span>
      ) : null}
      <span className="flex-1" />
      <Button
        pressed={state.diff}
        disabled={noNode}
        title={noNode ? NO_NODE_DIFF : undefined}
        onClick={() => onChange({ diff: !state.diff, compare: null }, true)}
      >
        <FileDiff size={14} aria-hidden="true" />
        {`Diff vs ${base ?? 'merge target'}`}
      </Button>
    </div>
  );
}

// ── tree + search ───────────────────────────────────────────────────────────────────────────────────────────────────

function TreePanel({
  projectId,
  source,
  tree,
  changes,
  selected,
  onOpen,
}: {
  projectId: string;
  source: Record<string, string>;
  tree: FilesTree;
  /** The diff's files while it shows: the tree marks these instead of the uncommitted ones. */
  changes: FilesDiff['files'] | undefined;
  selected: string | null;
  onOpen: (path: string, line?: number) => void;
}) {
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState<string | null>(null);
  const entries = useMemo(() => (changes ? withDiff(tree.entries, changes) : tree.entries), [tree.entries, changes]);
  const children = useMemo(() => childrenOf(entries), [entries]);
  const changed = useMemo(() => changedDirs(entries), [entries]);
  const [open, setOpen] = useState<Set<string>>(
    () => new Set([...(selected ? ancestors(selected) : []), ...(changes ? changed : [])]),
  );
  // The diff opens the folders of its files.
  useEffect(() => {
    if (changes) setOpen((s) => new Set([...s, ...changed]));
  }, [changes, changed]);
  // A file opened from the filter, search or diff shows in the tree with its folders open.
  useEffect(() => {
    if (selected)
      setOpen((s) => (ancestors(selected).every((d) => s.has(d)) ? s : new Set([...s, ...ancestors(selected)])));
  }, [selected]);
  const toggle = (dir: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(dir)) n.delete(dir);
      else n.add(dir);
      return n;
    });
  const matches = useMemo(() => filterFiles(entries, filter), [entries, filter]);
  const files = tree.entries.filter((e) => e.type !== 'dir').length;
  return (
    <>
      <CardHeader title="Files" right={<span className="font-mono">{`${files}${tree.truncated ? '+' : ''}`}</span>} />
      <form
        className="flex items-center gap-1.5 border-b border-bd px-3 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (filter.trim()) setQuery(filter.trim());
        }}
      >
        <label className="relative min-w-0 flex-1">
          <Search size={13} className="absolute top-1/2 left-2 -translate-y-1/2 text-tx3" aria-hidden="true" />
          <input
            aria-label="Filter files"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              if (!e.target.value) setQuery(null);
            }}
            placeholder="Filter names · Enter searches contents"
            className={`${field} w-full pl-7`}
          />
        </label>
      </form>
      {tree.truncated ? <Note>Large repo: the tree shows the first entries only — use search.</Note> : null}
      <div
        className={`min-h-40 overflow-auto py-1 max-lg:max-h-none ${
          changes ? 'max-h-[calc(100dvh-var(--vm-head,0px)-205px)]' : 'max-h-[calc(100vh-260px)]'
        }`}
      >
        {query ? (
          <SearchResults
            projectId={projectId}
            source={source}
            query={query}
            onOpen={onOpen}
            onClose={() => setQuery(null)}
          />
        ) : filter.trim() ? (
          matches.length === 0 ? (
            <Note>No file names match. Press Enter to search contents.</Note>
          ) : (
            <ul aria-label="Matching files">
              {matches.map((e) => (
                <li key={e.path}>
                  <FileRow
                    entry={e}
                    label={e.path}
                    depth={0}
                    selected={selected === e.path}
                    inDiff={!!changes}
                    onOpen={onOpen}
                  />
                </li>
              ))}
            </ul>
          )
        ) : entries.length === 0 ? (
          <Note>The repo is empty.</Note>
        ) : (
          <ul role="tree" aria-label="File tree">
            <TreeLevel
              dir=""
              depth={0}
              children={children}
              changed={changed}
              open={open}
              selected={selected}
              inDiff={!!changes}
              onToggle={toggle}
              onOpen={onOpen}
            />
          </ul>
        )}
      </div>
    </>
  );
}

function TreeLevel({
  dir,
  depth,
  children,
  changed,
  open,
  selected,
  inDiff,
  onToggle,
  onOpen,
}: {
  dir: string;
  depth: number;
  children: Map<string, TreeEntry[]>;
  /** Directories containing changed files (`changedDirs`). */
  changed: ReadonlySet<string>;
  open: ReadonlySet<string>;
  selected: string | null;
  inDiff: boolean;
  onToggle: (dir: string) => void;
  onOpen: (path: string) => void;
}) {
  return (
    <>
      {(children.get(dir) ?? []).map((e) =>
        e.type === 'dir' ? (
          <li key={e.path} role="treeitem" aria-expanded={open.has(e.path)} aria-selected={false}>
            <button
              type="button"
              onClick={() => onToggle(e.path)}
              className="flex h-7 w-full min-w-0 items-center gap-1.5 pr-3 text-start text-[13px] hover:bg-s2 max-md:h-10"
              style={{ paddingLeft: 8 + depth * 14 }}
            >
              <ChevronRight
                size={12}
                aria-hidden="true"
                className={`shrink-0 text-tx3 transition-transform ${open.has(e.path) ? 'rotate-90' : ''}`}
              />
              {open.has(e.path) ? (
                <FolderOpen size={14} aria-hidden="true" className="shrink-0 text-tx3" />
              ) : (
                <Folder size={14} aria-hidden="true" className="shrink-0 text-tx3" />
              )}
              <span className="min-w-0 flex-1 truncate">{baseName(e.path)}</span>
              {changed.has(e.path) ? (
                <span
                  className="size-1.5 shrink-0 rounded-full bg-yellow"
                  role="img"
                  aria-label="contains changes"
                  title="Contains changed files"
                />
              ) : null}
            </button>
            {open.has(e.path) ? (
              <ul role="group">
                <TreeLevel
                  dir={e.path}
                  depth={depth + 1}
                  children={children}
                  changed={changed}
                  open={open}
                  selected={selected}
                  inDiff={inDiff}
                  onToggle={onToggle}
                  onOpen={onOpen}
                />
              </ul>
            ) : null}
          </li>
        ) : (
          <li key={e.path} role="treeitem" aria-selected={selected === e.path}>
            <FileRow
              entry={e}
              label={baseName(e.path)}
              depth={depth}
              selected={selected === e.path}
              inDiff={inDiff}
              onOpen={onOpen}
            />
          </li>
        ),
      )}
    </>
  );
}

function FileRow({
  entry,
  label,
  depth,
  selected,
  inDiff,
  onOpen,
}: {
  entry: TreeEntry;
  label: string;
  depth: number;
  selected: boolean;
  /** The tree marks the diff's files: a deleted one leads to its block there. */
  inDiff: boolean;
  onOpen: (path: string) => void;
}) {
  const deleted = entry.status === 'D';
  return (
    <button
      type="button"
      onClick={() => onOpen(entry.path)}
      disabled={(deleted && !inDiff) || entry.type === 'submodule'}
      title={entry.path}
      className={`flex h-7 w-full min-w-0 items-center gap-1.5 pr-3 text-start text-[13px] max-md:h-10 ${
        selected ? 'bg-s3 font-semibold' : 'hover:bg-s2'
      } ${deleted ? 'text-tx3 line-through' : ''}`}
      style={{ paddingLeft: 8 + depth * 14 + 18 }}
    >
      <File size={14} aria-hidden="true" className="shrink-0 text-tx3" />
      <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{label}</span>
      {entry.status ? (
        <Pill tone={STATUS_TONE[entry.status] ?? 'gray'} mono>
          {entry.status}
        </Pill>
      ) : null}
    </button>
  );
}

function SearchResults({
  projectId,
  source,
  query,
  onOpen,
  onClose,
}: {
  projectId: string;
  source: Record<string, string>;
  query: string;
  onOpen: (path: string, line?: number) => void;
  onClose: () => void;
}) {
  const q = { ...source, q: query };
  const res = useQuery({
    queryKey: filesKey(projectId, 'search', q),
    queryFn: () => api.ops.getFilesSearch({ params: { id: projectId }, query: q as never }) as Promise<FilesSearch>,
    retry: false,
  });
  return (
    <div className="flex flex-col gap-1 px-1">
      <div className="flex items-center gap-2 px-2 py-1 text-[12px] text-tx3">
        <span className="min-w-0 flex-1 truncate">{`Contents matching “${query}”`}</span>
        <button type="button" onClick={onClose} className="text-blue hover:underline">
          Tree
        </button>
      </div>
      {res.error ? (
        <ErrorLine className="px-2 text-[13px]">{errorMessage(res.error)}</ErrorLine>
      ) : !res.data ? (
        <Note>Searching…</Note>
      ) : res.data.names.length + res.data.matches.length === 0 ? (
        <Note>Nothing found.</Note>
      ) : (
        <ul aria-label="Search results" className="flex flex-col">
          {res.data.names.map((p) => (
            <li key={`n:${p}`}>
              <button
                type="button"
                onClick={() => onOpen(p)}
                className="flex w-full min-w-0 items-center gap-1.5 rounded px-2 py-1 text-start hover:bg-s2"
              >
                <File size={13} aria-hidden="true" className="shrink-0 text-tx3" />
                <span className="min-w-0 truncate font-mono text-[12px]">{p}</span>
              </button>
            </li>
          ))}
          {res.data.matches.map((m, k) => (
            <li key={`m:${m.path}:${m.line}:${k}`}>
              <button
                type="button"
                onClick={() => onOpen(m.path, m.line)}
                className="flex w-full min-w-0 flex-col rounded px-2 py-1 text-start hover:bg-s2"
              >
                <span className="truncate font-mono text-[11px] text-tx3">{`${m.path}:${m.line}`}</span>
                <span className="truncate font-mono text-[12px]">{m.text.trim()}</span>
              </button>
            </li>
          ))}
          {res.data.truncated ? <Note>More results — refine the search.</Note> : null}
        </ul>
      )}
    </div>
  );
}

// ── diff ────────────────────────────────────────────────────────────────────────────────────────────────────────────

function DiffPane({
  projectId,
  source,
  diff,
  error,
  baseLabel,
  current,
  onJump,
  onOpen,
}: {
  projectId: string;
  source: Record<string, string>;
  diff: FilesDiff | undefined;
  error: Error | null;
  baseLabel: string | null;
  current: string | null;
  onJump: (path: string) => void;
  onOpen: (path: string) => void;
}) {
  const files = useMemo(() => (diff ? diffBlocks(diff) : []), [diff]);
  const untracked = new Set(diff?.files.flatMap((f) => (f.status === '?' ? [f.path] : [])));
  const adds = diff?.files.reduce((n, f) => n + (f.additions ?? 0), 0) ?? 0;
  const dels = diff?.files.reduce((n, f) => n + (f.deletions ?? 0), 0) ?? 0;
  return (
    <Card>
      <CardHeader
        title={`Diff vs ${baseLabel ?? 'merge target'}`}
        right={
          diff ? (
            <span className="font-mono" title={`${diff.base} → ${diff.head}`}>
              {`${plural(diff.files.length, 'file')} `}
              <span className="text-green">{`+${adds}`}</span> <span className="text-red">{`−${dels}`}</span>
            </span>
          ) : undefined
        }
      />
      {error ? (
        <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(error)}</ErrorLine>
      ) : !diff ? (
        <Note>Loading the diff…</Note>
      ) : diff.files.length === 0 ? (
        <Note>No changes against the base.</Note>
      ) : (
        <div className="flex flex-col gap-3 p-3">
          {/* Below lg the tree is not beside the diff: one select jumps to a file instead. */}
          {files.length > 1 ? (
            <select
              aria-label="Jump to a changed file"
              value=""
              onChange={(e) => onJump(e.target.value)}
              className={`${field} w-full pr-7 lg:hidden`}
            >
              <option value="">Jump to a file…</option>
              {files.map((f) => (
                <option key={f.path} value={f.path}>
                  {f.path}
                </option>
              ))}
            </select>
          ) : null}
          {diff.truncated ? <Note>The diff is large: only the first part is shown.</Note> : null}
          <DiffBlocks
            files={files}
            foldLong
            anchor={diffAnchor}
            current={current}
            onOpen={onOpen}
            empty={(f) =>
              untracked.has(f.path)
                ? 'New file, not added to git yet: Open shows it.'
                : diff.truncated && f.add + f.del > 0
                  ? 'Its lines are past the part of the diff shown here.'
                  : null
            }
            binary={(f) =>
              isImagePath(f.path) ? (
                <DiffImages projectId={projectId} source={source} base={diff.base} path={f.path} status={f.status} />
              ) : null
            }
          />
        </div>
      )}
    </Card>
  );
}
