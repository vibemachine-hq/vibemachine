/**
 * Creating and changing custom project templates (SPEC §17.14, VM-2843; expert mode): New template from a file or a
 * copy of an existing one, the editor (title, description, files, milestones, skills, prompts) and the file list that
 * Save as template shares. Repos, config and automations have no fields here: they stay, and change through the file.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ProjectTemplate } from '@vibem/shared';
import { ChevronRight } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { api, conflictVersion } from '../../lib/api.js';
import { useFormProblems } from '../../ui/formProblems.js';
import { ErrorLine } from '../../ui/kit.js';
import { AREA, Button, Dialog, INPUT, Segmented } from '../controls.js';
import { MONO_AREA } from '../../ui/fields.js';
import {
  changesOf,
  draftOf,
  draftProblems,
  mergeFiles,
  nextId,
  readPicked,
  readTemplateFile,
  templateErrorMessage,
  type Draft,
  type ListKey,
  type TemplateSource,
} from './model.js';
import { TEMPLATES_KEY, TEMPLATE_NAME_RE, saveErrorMessage, saveTemplate, skillName } from './shared.js';

const LABEL = 'flex min-w-0 flex-col gap-1 text-[12px] text-tx2';

/** A button that opens the file picker. */
function PickFiles({
  children,
  multiple = false,
  accept,
  onPick,
}: {
  children: ReactNode;
  multiple?: boolean;
  accept?: string;
  onPick: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <Button onClick={() => input.current?.click()}>{children}</Button>
      <input
        ref={input}
        type="file"
        hidden
        multiple={multiple}
        accept={accept}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          // The same file can be picked again after it was changed.
          e.target.value = '';
          if (files.length) onPick(files);
        }}
      />
    </>
  );
}

function ListSection({
  title,
  count,
  actions,
  empty,
  children,
}: {
  title: string;
  count: number;
  actions: ReactNode;
  empty: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2 border-t border-bd pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-[13px] font-[650] text-tx">
          {title} <span className="font-mono text-[12px] font-normal text-tx3">{count}</span>
        </h3>
        {actions}
      </div>
      {count ? (
        <ul className="flex min-w-0 flex-col gap-2">{children}</ul>
      ) : (
        <p className="text-[12px] text-tx3">{empty}</p>
      )}
    </section>
  );
}

/** One entry as a fold; a new one, or one with a problem, starts open. */
function Item({
  name,
  open,
  onRemove,
  children,
}: {
  name: string;
  open: boolean;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <li className="min-w-0 rounded-md border border-bd">
      <details open={open} className="group">
        <summary className="flex min-h-9 cursor-pointer items-center px-3 py-1 text-[13px] text-tx [overflow-wrap:anywhere] max-md:min-h-11">
          <ChevronRight size={14} aria-hidden="true" className="mr-1.5 shrink-0 text-tx3 group-open:rotate-90" />
          {name}
        </summary>
        <div className="flex min-w-0 flex-col gap-2 border-t border-bd p-3">
          {children}
          <div>
            <Button kind="danger" label={`Remove ${name}`} onClick={onRemove}>
              Remove
            </Button>
          </div>
        </div>
      </details>
    </li>
  );
}

/** The files of a template: picked from the computer or written here. */
export function FileList({
  files,
  onChange,
  title,
  empty,
  opened,
}: {
  files: Draft['files'];
  onChange: (files: Draft['files']) => void;
  title: string;
  empty: string;
  /** Ids of the entries to show open. */
  opened?: ReadonlySet<number>;
}) {
  const [refused, setRefused] = useState<string[]>([]);
  const [added, setAdded] = useState<ReadonlySet<number>>(new Set());
  const set = (id: number, part: Partial<Draft['files'][number]>) =>
    onChange(files.map((f) => (f.id === id ? { ...f, ...part } : f)));
  // The list as it is when the picked files have been read, not as it was at the click.
  const now = useRef(files);
  now.current = files;
  const pick = async (picked: File[]) => {
    const read = await readPicked(picked);
    setRefused(read.refused);
    if (read.files.length) onChange(mergeFiles(now.current, read.files));
  };
  return (
    <ListSection
      title={title}
      count={files.length}
      empty={empty}
      actions={
        <>
          <PickFiles multiple onPick={(f) => void pick(f)}>
            Add files…
          </PickFiles>
          <Button
            onClick={() => {
              const id = nextId();
              setAdded(new Set([...added, id]));
              onChange([...files, { id, path: '', content: '' }]);
            }}
          >
            New file
          </Button>
        </>
      }
    >
      {refused.length ? (
        <li>
          <ErrorLine className="text-[12px]">{refused.join(' ')}</ErrorLine>
        </li>
      ) : null}
      {files.map((f) => (
        <Item
          key={f.id}
          name={f.path || 'New file'}
          open={added.has(f.id) || (opened?.has(f.id) ?? false)}
          onRemove={() => onChange(files.filter((x) => x.id !== f.id))}
        >
          <label className={LABEL}>
            Path in the workspace
            <input
              className={`${INPUT} font-mono`}
              data-field={`files-${f.id}`}
              value={f.path}
              maxLength={300}
              placeholder="docs/README.md"
              onChange={(e) => set(f.id, { path: e.target.value.trim() })}
            />
          </label>
          <label className={LABEL}>
            Text
            <textarea
              className={MONO_AREA}
              rows={8}
              maxLength={100_000}
              value={f.content}
              onChange={(e) => set(f.id, { content: e.target.value })}
            />
          </label>
        </Item>
      ))}
    </ListSection>
  );
}

/** Edits a custom template: writes what changed with the version it was opened at. */
export function EditTemplateDialog({ template: t, onClose }: { template: ProjectTemplate; onClose: () => void }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(() => draftOf(t));
  const [version, setVersion] = useState(t.version);
  const [added, setAdded] = useState<ReadonlySet<number>>(new Set());
  const save = useMutation({
    mutationFn: (body: NonNullable<ReturnType<typeof changesOf>>) => saveTemplate(t.name, body, version),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: TEMPLATES_KEY });
      onClose();
    },
    // Saving again replaces the other change, as the message says.
    onError: (err) => setVersion((v) => conflictVersion(err) ?? v),
  });
  const problems = draftProblems(draft);
  const form = useFormProblems(problems);
  const submit = () =>
    form.attempt(() => {
      const body = changesOf(draft, t);
      if (body) save.mutate(body);
      else onClose();
    });
  const bad = new Set(form.shown ? [Number(form.shown.field.split('-')[1])] : []);
  const isOpen = (id: number) => added.has(id) || bad.has(id);
  const update = <K extends ListKey>(key: K, list: Draft[K]) => setDraft((d) => ({ ...d, [key]: list }));
  const add = <K extends ListKey>(key: K, item: Omit<Draft[K][number], 'id'>) => {
    const id = nextId();
    setAdded(new Set([...added, id]));
    update(key, [...draft[key], { ...item, id }] as Draft[K]);
  };
  const set = <K extends ListKey>(key: K, id: number, part: Partial<Draft[K][number]>) =>
    update(key, draft[key].map((x) => (x.id === id ? { ...x, ...part } : x)) as Draft[K]);
  const remove = (key: ListKey, id: number) => update(key, draft[key].filter((x) => x.id !== id) as Draft[typeof key]);
  const b = t.bundle;
  const kept = [
    b.repos.length ? 'extra repos' : '',
    Object.keys(b.config).length ? 'config' : '',
    b.automations.length ? 'automations' : '',
  ].filter(Boolean);
  return (
    <Dialog
      title={`Edit template ${t.name}`}
      size="wide"
      anchor="top"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending} onClick={submit}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div
        ref={form.form.ref}
        onBlur={form.form.onBlur}
        // The message pinned at the end must not cover the field that gets the focus.
        className="flex min-w-0 flex-col gap-3 [&_[data-field]]:scroll-mb-24"
      >
        <label className={LABEL}>
          Title
          <input
            className={INPUT}
            data-field="title"
            value={draft.title}
            maxLength={200}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          />
        </label>
        <label className={LABEL}>
          Description
          <textarea
            className={AREA}
            rows={2}
            value={draft.description}
            placeholder="What projects is it for?"
            onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          />
        </label>
        <FileList
          title="Workspace files"
          empty="No files of its own: projects get the generic ones."
          files={draft.files}
          onChange={(files) => update('files', files)}
          opened={bad}
        />
        <ListSection
          title="Milestones"
          count={draft.milestones.length}
          empty="No starter milestones."
          actions={<Button onClick={() => add('milestones', { title: '', acceptance: '' })}>Add milestone</Button>}
        >
          {draft.milestones.map((m) => (
            <Item
              key={m.id}
              name={m.title || 'New milestone'}
              open={isOpen(m.id)}
              onRemove={() => remove('milestones', m.id)}
            >
              <label className={LABEL}>
                Title
                <input
                  className={INPUT}
                  data-field={`milestones-${m.id}`}
                  value={m.title}
                  maxLength={300}
                  onChange={(e) => set('milestones', m.id, { title: e.target.value })}
                />
              </label>
              <label className={LABEL}>
                Acceptance, one per line
                <textarea
                  className={AREA}
                  rows={3}
                  value={m.acceptance}
                  onChange={(e) => set('milestones', m.id, { acceptance: e.target.value })}
                />
              </label>
            </Item>
          ))}
        </ListSection>
        <ListSection
          title="Skills"
          count={draft.skills.length}
          empty="No skills of its own."
          actions={
            <Button onClick={() => add('skills', { content: '---\nname: \ndescription: \n---\n\n' })}>Add skill</Button>
          }
        >
          {draft.skills.map((s) => (
            <Item
              key={s.id}
              name={skillName(s.content) || 'New skill'}
              open={isOpen(s.id)}
              onRemove={() => remove('skills', s.id)}
            >
              <label className={LABEL}>
                SKILL.md
                <textarea
                  className={MONO_AREA}
                  rows={8}
                  data-field={`skills-${s.id}`}
                  value={s.content}
                  onChange={(e) => set('skills', s.id, { content: e.target.value })}
                />
              </label>
              {Object.keys(s.files ?? {}).length ? (
                <p className="text-[12px] text-tx3 [overflow-wrap:anywhere]">{`Kept with it: ${Object.keys(s.files!).join(', ')}`}</p>
              ) : null}
            </Item>
          ))}
        </ListSection>
        <ListSection
          title="Prompts"
          count={draft.prompts.length}
          empty="No prompts of its own."
          actions={<Button onClick={() => add('prompts', { name: '', body: '' })}>Add prompt</Button>}
        >
          {draft.prompts.map((p) => (
            <Item key={p.id} name={p.name || 'New prompt'} open={isOpen(p.id)} onRemove={() => remove('prompts', p.id)}>
              <label className={LABEL}>
                Name
                <input
                  className={`${INPUT} font-mono`}
                  data-field={`prompts-${p.id}`}
                  value={p.name}
                  maxLength={64}
                  placeholder="rules.dev"
                  onChange={(e) => set('prompts', p.id, { name: e.target.value.trim() })}
                />
              </label>
              <label className={LABEL}>
                Text
                <textarea
                  className={MONO_AREA}
                  rows={6}
                  value={p.body}
                  onChange={(e) => set('prompts', p.id, { body: e.target.value })}
                />
              </label>
            </Item>
          ))}
        </ListSection>
        {kept.length ? (
          <p className="border-t border-bd pt-3 text-[12px] text-tx3">
            {`Not edited here and kept: ${kept.join(', ')}. To change that, download the template, edit the file and create it again with Replace.`}
          </p>
        ) : null}
        {/* In view wherever the form is scrolled to: the field at fault may be far above its end. */}
        <div className="sticky -bottom-px z-10 flex flex-col gap-1 bg-s1 py-2 [overflow-wrap:anywhere] empty:hidden">
          {form.shown ? <ErrorLine>{form.shown.text}</ErrorLine> : null}
          {save.error ? <ErrorLine>{templateErrorMessage(save.error)}</ErrorLine> : null}
        </div>
      </div>
    </Dialog>
  );
}

type From = 'copy' | 'file';

/** New template: from a downloaded file, or a copy of a listed template (`copyOf` opens it on that one). */
export function NewTemplateDialog({
  templates,
  copyOf,
  onClose,
}: {
  templates: readonly ProjectTemplate[];
  copyOf?: ProjectTemplate;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const free = (base: string) => freeName(base, templates);
  const [from, setFrom] = useState<From>(copyOf ? 'copy' : 'file');
  const [source, setSource] = useState<ProjectTemplate | undefined>(copyOf ?? templates[0]);
  const [file, setFile] = useState<{ label: string; read: TemplateSource } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [name, setName] = useState(copyOf ? free(`${copyOf.name}-copy`) : '');
  const [title, setTitle] = useState(copyOf ? `${copyOf.title} (copy)` : '');
  const [description, setDescription] = useState(copyOf?.description ?? '');
  const [replace, setReplace] = useState(false);
  const fill = (s: { name: string; title: string; description: string }) => {
    setName(s.name);
    setTitle(s.title);
    setDescription(s.description);
  };
  const copyFrom = (t: ProjectTemplate | undefined) => {
    setSource(t);
    if (t) fill({ name: free(`${t.name}-copy`), title: `${t.title} (copy)`, description: t.description });
  };
  const pick = async (f: File) => {
    try {
      const read = readTemplateFile(await f.text());
      setFile({ label: f.name, read });
      setFileError(null);
      fill({ name: read.name ?? '', title: read.title ?? '', description: read.description ?? '' });
    } catch (err) {
      setFile(null);
      setFileError(err instanceof Error ? err.message : String(err));
    }
  };
  const bundle = from === 'copy' ? source?.bundle : file?.read.bundle;
  const form = useFormProblems([
    ...(bundle ? [] : [{ field: 'source', text: from === 'file' ? 'Choose a template file.' : 'Choose a template.' }]),
    ...(TEMPLATE_NAME_RE.test(name)
      ? []
      : [{ field: 'name', text: 'Name: lower-case letters, digits and "-", starting with a letter (at most 40).' }]),
  ]);
  const create = useMutation({
    mutationFn: () =>
      api.ops.createTemplate({
        body: {
          name,
          ...(title.trim() ? { title: title.trim() } : {}),
          description,
          bundle: bundle as ProjectTemplate['bundle'],
          ...(replace ? { replace: true } : {}),
        },
      }) as Promise<ProjectTemplate>,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: TEMPLATES_KEY });
      onClose();
    },
  });
  return (
    <Dialog
      title="New template"
      size="form"
      anchor="top"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={create.isPending} onClick={() => form.attempt(() => create.mutate())}>
            {create.isPending ? 'Creating…' : 'Create template'}
          </Button>
        </>
      }
    >
      <div ref={form.form.ref} onBlur={form.form.onBlur} className="flex min-w-0 flex-col gap-3">
        <Segmented<From>
          label="Start from"
          value={from}
          options={['file', 'copy']}
          labels={{ file: 'A file', copy: 'A copy' }}
          onChange={(v) => {
            setFrom(v);
            create.reset();
            if (v === 'copy') copyFrom(source);
            else
              fill({
                name: file?.read.name ?? '',
                title: file?.read.title ?? '',
                description: file?.read.description ?? '',
              });
          }}
        />
        {from === 'copy' ? (
          <label className={LABEL}>
            Copy of
            <select
              className={INPUT}
              data-field="source"
              value={source?.name ?? ''}
              onChange={(e) => copyFrom(templates.find((t) => t.name === e.target.value))}
            >
              {templates.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.builtin ? t.title : `${t.title} (custom)`}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[13px]">
            <PickFiles accept=".json,application/json" onPick={(f) => void pick(f[0]!)}>
              {file ? 'Choose another file…' : 'Choose file…'}
            </PickFiles>
            <span className="min-w-0 text-tx3 [overflow-wrap:anywhere]">
              {file ? file.label : 'A template downloaded here or on another master (.json)'}
            </span>
          </div>
        )}
        {from === 'file' && fileError ? <ErrorLine>{fileError}</ErrorLine> : null}
        <label className={LABEL}>
          Name
          <input
            className={`${INPUT} font-mono`}
            data-field="name"
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className={LABEL}>
          Title
          <input className={INPUT} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className={LABEL}>
          Description
          <textarea
            className={AREA}
            rows={2}
            value={description}
            placeholder="What projects is it for?"
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-[13px] max-md:min-h-11">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
          Replace a custom template of this name
        </label>
        {form.shown ? <ErrorLine>{form.shown.text}</ErrorLine> : null}
        {create.error ? (
          <ErrorLine className="[overflow-wrap:anywhere]">{saveErrorMessage(create.error, name)}</ErrorLine>
        ) : null}
      </div>
    </Dialog>
  );
}

/** `base`, or `base-2`, `base-3` … when a template has that name already; at most 40 characters. */
export function freeName(base: string, templates: readonly Pick<ProjectTemplate, 'name'>[]): string {
  const taken = new Set(templates.map((t) => t.name));
  const fit = (suffix: string) => `${base.slice(0, 40 - suffix.length).replace(/-+$/, '')}${suffix}`;
  for (let n = 1; ; n++) {
    const name = fit(n === 1 ? '' : `-${n}`);
    if (!taken.has(name)) return name;
  }
}
