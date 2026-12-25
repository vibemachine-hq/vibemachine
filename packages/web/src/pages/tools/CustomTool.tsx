/**
 * Own tools of the catalog (VM-2844, expert mode): Add own tool / Edit (search in Nix packages, name, description,
 * category, check command → `POST /tools/catalog/custom`) and the question before one is removed, which says on which
 * nodes and in which project lists it is. The master decides who may do it: its refusal shows here, the text stays.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ToolCatalog, ToolCatalogCustom, ToolList } from '@vibem/shared';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { useFormProblems, type FormProblem } from '../../ui/formProblems.js';
import { ErrorLine, Pill } from '../../ui/kit.js';
import { AREA, Button, Dialog, INPUT } from '../controls.js';
import { useCatalogText } from '../../ui/simple.js';
import { categoryLabel, ownCategories, TOOL_CATALOG_KEY, type CatalogTool, type NodeCell } from './model.js';
import { useNixSearch, useToolsRefresh, type NixPackage } from './parts.js';

const LABEL = 'flex min-w-0 flex-col gap-1 text-[12px] text-tx2';
// As `ToolCatalogCustom` of @vibem/shared has them (its schemas stay out of the bundle).
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ATTR = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/;

export interface CustomDraft {
  name: string;
  attr: string;
  description: string;
  category: string;
  smoke: string;
}

export const draftOfTool = (t: CatalogTool | undefined): CustomDraft => ({
  name: t?.name ?? '',
  attr: t?.package ?? '',
  description: t?.description ?? '',
  category: t?.category ?? 'custom',
  smoke: t?.smoke ?? '',
});

/** A catalog name for a package: the last part of its attribute (`python313Packages.black` → `black`). */
export function nameForAttr(attr: string): string {
  return (attr.split('.').at(-1) ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64)
    .replace(/-+$/, '');
}

/** The draft with the chosen package in it; `fixedName`: an existing entry keeps its name. */
export function withPackage(d: CustomDraft, p: NixPackage, fixedName: boolean): CustomDraft {
  return {
    ...d,
    name: fixedName ? d.name : nameForAttr(p.attr),
    attr: p.attr,
    description: (p.description.trim() || p.attr).slice(0, 300),
  };
}

/** What keeps the draft from being saved; a taken name is refused here: the master would replace an own tool. */
export function customProblems(
  d: CustomDraft,
  tools: readonly Pick<CatalogTool, 'name' | 'custom'>[],
  fixedName: boolean,
): FormProblem[] {
  const taken = fixedName ? undefined : tools.find((t) => t.name === d.name);
  return [
    ...(ATTR.test(d.attr)
      ? []
      : [{ field: 'attr', text: 'Nix package: search for one above, or type its attribute, e.g. graphicsmagick.' }]),
    ...(fixedName || NAME.test(d.name)
      ? []
      : [
          {
            field: 'name',
            text: 'Name: lower-case letters, digits, "-" and "_", starting with a letter or digit (at most 64).',
          },
        ]),
    ...(taken
      ? [
          {
            field: 'name',
            text: taken.custom
              ? `Name: ${d.name} is already one of your own tools. Open it to change it, or pick another name.`
              : `Name: the catalog already has ${d.name}. Pick another name.`,
          },
        ]
      : []),
    ...(d.description.trim() ? [] : [{ field: 'description', text: 'Description: say what the tool is for.' }]),
  ];
}

/** The whole entry (the master keeps nothing that is left out); size and licence belong to the package they came with. */
export function customBody(d: CustomDraft, before: CatalogTool | undefined): ToolCatalogCustom {
  const same = before?.package === d.attr ? before : undefined;
  return {
    name: d.name,
    attr: d.attr,
    description: d.description.trim(),
    category: d.category,
    ...(d.smoke.trim() ? { smoke: d.smoke.trim() } : {}),
    ...(same && same.size_mb > 0 ? { size_mb: same.size_mb } : {}),
    ...(same?.licence && same.licence !== 'unknown' ? { licence: same.licence } : {}),
  };
}

/** Add own tool; with `tool`: edit that own tool. */
export function CustomToolDialog({
  tools,
  tool,
  onClose,
  onSaved,
}: {
  tools: readonly CatalogTool[];
  tool?: CatalogTool;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const qc = useQueryClient();
  const refresh = useToolsRefresh();
  const save = useMutation({
    mutationFn: (d: CustomDraft) =>
      api.ops.addCatalogEntry({ body: customBody(d, tool) as never }) as Promise<ToolCatalog>,
    onSuccess: (c, d) => {
      qc.setQueryData(TOOL_CATALOG_KEY, c);
      refresh();
      onSaved(d.name);
    },
  });
  return (
    <CustomToolForm
      tools={tools}
      {...(tool ? { tool } : {})}
      pending={save.isPending}
      error={save.error}
      onClose={onClose}
      onSave={(d) => save.mutate(d)}
    />
  );
}

/** The dialog itself; `initial` / `initialQuery` open it filled in. */
export function CustomToolForm({
  tools,
  tool,
  initial,
  initialQuery = '',
  pending = false,
  error,
  onClose,
  onSave,
}: {
  tools: readonly CatalogTool[];
  tool?: CatalogTool;
  initial?: CustomDraft;
  initialQuery?: string;
  pending?: boolean;
  error?: unknown;
  onClose: () => void;
  onSave: (d: CustomDraft) => void;
}) {
  const words = useCatalogText();
  const [draft, setDraft] = useState<CustomDraft>(initial ?? draftOfTool(tool));
  const set = (o: Partial<CustomDraft>) => setDraft((d) => ({ ...d, ...o }));
  const form = useFormProblems(customProblems(draft, tools, !!tool));
  const categories = ownCategories([...tools, draft]);
  return (
    <Dialog
      title={tool ? `Edit ${tool.name}` : 'Add own tool'}
      size="form"
      anchor="top"
      onClose={onClose}
      error={
        form.shown || error ? (
          <ErrorLine className="border-t border-bd px-4 py-2 [overflow-wrap:anywhere]">
            {form.shown?.text ?? errorMessage(error)}
          </ErrorLine>
        ) : null
      }
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={pending} onClick={() => form.attempt(() => onSave(draft))}>
            {pending ? 'Saving…' : tool ? 'Save' : 'Add tool'}
          </Button>
        </>
      }
    >
      <div ref={form.form.ref} onBlur={form.form.onBlur} className="flex min-w-0 flex-col gap-3">
        <PackagePicker
          tools={tools}
          chosen={draft.attr}
          initialQuery={initialQuery}
          onPick={(p) => setDraft((d) => withPackage(d, p, !!tool))}
        />
        <label className={LABEL}>
          Nix package
          <input
            className={`${INPUT} font-mono`}
            data-field="attr"
            value={draft.attr}
            maxLength={128}
            placeholder="graphicsmagick"
            onChange={(e) => set({ attr: e.target.value.trim() })}
          />
        </label>
        {tool ? null : (
          <label className={LABEL}>
            Name
            <input
              className={`${INPUT} font-mono`}
              data-field="name"
              value={draft.name}
              maxLength={64}
              onChange={(e) => set({ name: e.target.value.trim() })}
            />
          </label>
        )}
        <label className={LABEL}>
          Description
          <textarea
            className={AREA}
            data-field="description"
            rows={2}
            value={draft.description}
            maxLength={300}
            placeholder="What is it for? Agents read this too."
            onChange={(e) => set({ description: e.target.value })}
          />
        </label>
        <label className={LABEL}>
          Category
          <select className={INPUT} value={draft.category} onChange={(e) => set({ category: e.target.value })}>
            {categories.map((c) => (
              <option key={c} value={c}>
                {categoryLabel(c)}
              </option>
            ))}
          </select>
        </label>
        <div className="flex min-w-0 flex-col gap-1">
          <label className={LABEL}>
            Check command
            <input
              className={`${INPUT} font-mono`}
              value={draft.smoke}
              maxLength={300}
              placeholder={`${draft.name || 'tool'} --version`}
              aria-describedby="custom-tool-check"
              onChange={(e) => set({ smoke: e.target.value })}
            />
          </label>
          <p id="custom-tool-check" className="text-[12px] text-tx3">
            {words(
              'Optional. Runs on each node after the package was installed or updated there and must exit with 0. A failure shows its output on the tool.',
            )}
          </p>
        </div>
        {tool ? null : (
          <p className="text-[12px] text-tx3">
            {words(
              "Nothing is installed yet: choose Every node on the tool, or add it to a project's list. Updates come with the nixpkgs revision.",
            )}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** Search in Nix packages; a result fills the form. */
function PackagePicker({
  tools,
  chosen,
  initialQuery,
  onPick,
}: {
  tools: readonly CatalogTool[];
  chosen: string;
  initialQuery: string;
  onPick: (p: NixPackage) => void;
}) {
  const [text, setText] = useState(initialQuery);
  const [q, setQ] = useState(initialQuery);
  const { res, building } = useNixSearch(q);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <form
        className="flex min-w-0 items-center gap-2"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setQ(text.trim());
        }}
      >
        <span className="relative min-w-0 flex-1">
          <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search Nix packages"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Name or what it does"
            className={`${INPUT} pl-8`}
          />
        </span>
        <Button type="submit" disabled={!text.trim()}>
          Search
        </Button>
      </form>
      {!q ? (
        <p className="text-[12px] text-tx3">Search the Nix packages: the one you choose fills in the fields below.</p>
      ) : res.error ? (
        <ErrorLine className="flex flex-wrap items-center gap-2 text-[12px]">
          {errorMessage(res.error)}
          <Button onClick={() => void res.refetch()}>Retry</Button>
        </ErrorLine>
      ) : !res.data ? (
        <p role="status" className="text-[12px] text-tx3">
          {building ? 'Building the package index of this revision (about a minute, once)…' : 'Searching…'}
        </p>
      ) : res.data.items.length === 0 ? (
        <p className="text-[12px] text-tx3">{`No Nix package matches “${q}”.`}</p>
      ) : (
        <ul
          aria-label="Matching packages"
          className="flex max-h-56 min-w-0 flex-col divide-y divide-bd overflow-y-auto rounded-md border border-bd"
        >
          {res.data.items.map((p) => {
            const inCatalog = tools.find((t) => t.source === 'nix' && t.package === p.attr);
            return (
              <li key={p.attr}>
                <button
                  type="button"
                  aria-pressed={chosen === p.attr}
                  onClick={() => onPick(p)}
                  className={`flex min-h-11 w-full min-w-0 flex-col justify-center px-3 py-1.5 text-start text-[12px] hover:bg-s2 ${
                    chosen === p.attr ? 'bg-s3' : ''
                  }`}
                >
                  <span className="flex w-full min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate font-mono text-[13px] font-semibold" title={p.attr}>
                      {p.attr}
                    </span>
                    {inCatalog ? <Pill tone="tx3">in catalog</Pill> : null}
                    <span className="ml-auto max-w-24 shrink-0 truncate font-mono text-tx2">{p.version}</span>
                  </span>
                  <span className="line-clamp-2 text-tx3">{p.description || 'no description'}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export interface ProjectListRef {
  project: { id: string; name: string };
  entries: readonly Pick<ToolList['entries'][number], 'entry'>[];
  loaded: boolean;
}

/** The project's list names the entry, by its name or its Nix attribute. */
export const listNames = (
  l: Pick<ProjectListRef, 'entries'>,
  t: Pick<CatalogTool, 'name' | 'source' | 'package'>,
): boolean => l.entries.some((e) => e.entry === t.name || (t.source === 'nix' && e.entry === `nix:${t.package}`));

/** The question before an own tool leaves the catalog: where it is used, and what could not be read. */
export function RemoveCustomTool({
  tool: t,
  cells,
  lists,
  projectsRead,
  pending = false,
  error,
  onClose,
  onRemove,
}: {
  tool: CatalogTool;
  cells: readonly NodeCell[];
  lists: readonly ProjectListRef[];
  /** The projects themselves were read; else no list is known. */
  projectsRead: boolean;
  pending?: boolean;
  error?: unknown;
  onClose: () => void;
  onRemove: () => void;
}) {
  const words = useCatalogText();
  // A failed check still has the package installed: the version says so.
  const on = cells.filter((c) => c.state === 'installed' || c.version !== null).map((c) => c.node);
  const unknown = cells.filter((c) => c.state === 'unknown').map((c) => c.node);
  const users = lists.filter((l) => listNames(l, t)).map((l) => l.project.name);
  const unread = lists.filter((l) => !l.loaded).map((l) => l.project.name);
  return (
    <Dialog
      title={`Remove ${t.name} from the catalog?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={pending} onClick={onRemove}>
            {pending ? 'Removing…' : `Remove ${t.name}`}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-2 text-[13px] [overflow-wrap:anywhere]">
        <p>{`Your own tool ${t.name} (Nix package ${t.package}) leaves the catalog and the ${words('every-node')} list.`}</p>
        <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="text-tx3">{words('Nodes')}</dt>
          <dd>
            {on.length ? `Installed for every project on ${on.join(', ')}.` : words('On no node for every project.')}
            {unknown.length ? <span className="text-yellow">{` Not known: ${unknown.join(', ')}.`}</span> : null}
          </dd>
          <dt className="text-tx3">Projects</dt>
          <dd>
            {!projectsRead ? (
              <span className="text-yellow">The projects could not be read yet: some may use it.</span>
            ) : (
              <>
                {users.length
                  ? `In the tool list of ${users.join(', ')}. Take it off there too.`
                  : unread.length
                    ? null
                    : 'In no project list.'}
                {unread.length ? (
                  <span className="text-yellow">{` Not read, may use it: ${unread.join(', ')}.`}</span>
                ) : null}
              </>
            )}
          </dd>
        </dl>
        <p className="text-tx2">
          {words('Nodes drop it from their profiles at the next sync; running sessions keep their store paths.')}
        </p>
        {error ? <ErrorLine>{errorMessage(error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}
