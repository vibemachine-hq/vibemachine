/**
 * Project templates in the web UI (SPEC §17.14, task VM-776; DESIGN §4 `TemplatePicker`, mockup Projects.dc.html):
 * the picker of the New project dialog, Settings › Templates (built-ins and custom ones, Show, Delete custom) and
 * Project settings › Save as template; New template, Copy and Edit are in `TemplateEditor.tsx` (VM-2843).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BUILTIN_TEMPLATES, DEFAULT_TEMPLATE, type Project, type ProjectTemplate } from '@vibem/shared';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { downloadText } from '../../ui/download.js';
import { ExpertOnly, useKitMode } from '../../ui/simple.js';
import { ago } from '../../ui/format.js';
import { ActionRow, Card, CardHeader, ErrorLine, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { AREA, Button, Dialog, INPUT } from '../controls.js';
import { rovingTabIndex } from '../../ui/ariaKeys.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { useFormProblems } from '../../ui/formProblems.js';
import { fileProblems, templateFileText, templateRefusal, type Draft } from './model.js';
import { EditTemplateDialog, FileList, NewTemplateDialog } from './TemplateEditor.js';
import { TEMPLATES_KEY, TEMPLATE_NAME_RE, saveErrorMessage, skillName } from './shared.js';

export { TEMPLATES_KEY, TEMPLATE_NAME_RE, saveErrorMessage, skillName } from './shared.js';

export const DEFAULT_TEMPLATE_NAME: string = DEFAULT_TEMPLATE;

/** The project templates; `enabled: false` holds the request back (the setup wizard before sign-in, VM-1981). */
export function useTemplates({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    enabled,
    queryKey: TEMPLATES_KEY,
    queryFn: async () =>
      ((await api.ops.listTemplates({ query: { limit: 200 } as never })) as { items: ProjectTemplate[] }).items,
    staleTime: 60_000,
  });
}

/** Built-ins first in their canonical order (`generic`, the default, leads), then custom ones by name. */
export function orderTemplates(list: readonly ProjectTemplate[]): ProjectTemplate[] {
  const rank = (name: string) => {
    const i = (BUILTIN_TEMPLATES as readonly string[]).indexOf(name);
    return i < 0 ? BUILTIN_TEMPLATES.length : i;
  };
  const builtin = list
    .filter((t) => t.builtin)
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  const custom = list.filter((t) => !t.builtin).sort((a, b) => a.name.localeCompare(b.name));
  return [...builtin, ...custom];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a template brings, e.g. `3 files · 2 milestones · 1 automation` (empty parts left out). */
export function bundleSummary(t: Pick<ProjectTemplate, 'bundle'>): string {
  const b = t.bundle;
  const parts = [
    b.files.length ? plural(b.files.length, 'file') : '',
    b.repos.length ? plural(b.repos.length, 'extra repo') : '',
    Object.keys(b.config).length ? plural(Object.keys(b.config).length, 'config section') : '',
    b.milestones.length ? plural(b.milestones.length, 'milestone') : '',
    b.automations.length ? plural(b.automations.length, 'automation') : '',
    b.skills.length ? plural(b.skills.length, 'skill') : '',
    b.prompts.length ? plural(b.prompts.length, 'prompt') : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'empty bundle';
}

/** A valid template name proposed from a project slug (`My Shop 2` → `my-shop-2`). */
export function templateNameFrom(slug: string): string {
  const s = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 40)
    .replace(/-+$/, '');
  return TEMPLATE_NAME_RE.test(s) ? s : 'my-template';
}

/** What a built-in's tile says under its name: at most five words (VM-2747). */
const TILE_TEXT: Record<(typeof BUILTIN_TEMPLATES)[number], string> = {
  generic: 'Any language',
  'node-ts': 'pnpm and Vitest',
  'python-uv': 'uv and pytest',
  rust: 'clippy and rustfmt',
  android: 'Gradle wrapper, JDK 17',
  'docs-only': 'Markdown, no build',
};

/** The tile's short text: a built-in's own, a custom template's description when it has at most five words. */
export function tileText(t: Pick<ProjectTemplate, 'name' | 'description' | 'builtin'>): string | null {
  if (t.builtin) return (TILE_TEXT as Record<string, string>)[t.name] ?? null;
  const words = t.description.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 5 ? words.join(' ') : null;
}

/**
 * `TemplatePicker` (DESIGN §4): a grid of template buttons (title + at most five words), on phones a select; the
 * selected one's full description stands once below (VM-2747). Custom templates carry a "custom" tag. While the list
 * loads or fails the project still gets the default template.
 */
export function TemplatePicker({ value, onChange }: { value: string; onChange: (name: string) => void }) {
  const templates = useTemplates();
  const phone = useMediaQuery(PHONE_QUERY);
  const list = orderTemplates(templates.data ?? []);
  const selected = list.find((t) => t.name === value);
  return (
    <div className="mt-3 flex flex-col gap-1">
      <span id="template-picker-label" className="text-[12px] text-tx2">
        Template (optional)
      </span>
      {templates.error ? (
        <p className="text-[12px] text-tx3">
          Templates could not be loaded ({errorMessage(templates.error)}); the project starts from the generic one.
        </p>
      ) : templates.isPending ? (
        <p className="text-[12px] text-tx3">Loading templates…</p>
      ) : (
        <>
          {phone ? (
            <select
              aria-labelledby="template-picker-label"
              value={value}
              onChange={(e) => onChange(e.target.value)}
              className={INPUT}
            >
              {list.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.builtin ? t.title : `${t.title} (custom)`}
                </option>
              ))}
            </select>
          ) : (
            <div
              role="radiogroup"
              aria-labelledby="template-picker-label"
              className="grid grid-cols-3 gap-2 p-0.5 max-sm:grid-cols-2 sm:max-h-[262px] sm:overflow-y-auto"
            >
              {list.map((t, i) => {
                const on = t.name === value;
                const text = tileText(t);
                return (
                  <button
                    key={t.name}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    tabIndex={rovingTabIndex(list, i, (x) => x.name === value)}
                    title={t.description || undefined}
                    onClick={() => onChange(t.name)}
                    className={`flex min-w-0 flex-col items-start gap-0.5 rounded-md border bg-s2 px-2.5 py-2 text-start hover:bg-s3 ${on ? 'border-ac ring-1 ring-ac' : 'border-bd'}`}
                  >
                    {/* The whole title, wrapped (VM-1819: 'Node.js + TypeScr…' was cut and the tooltip needs a hover). */}
                    <span className="flex w-full min-w-0 items-start gap-1">
                      <span className="min-w-0 text-[13px] leading-tight font-semibold text-tx [overflow-wrap:anywhere]">
                        {t.title}
                      </span>
                      {t.builtin ? null : (
                        <span className="ml-auto shrink-0 text-[10px] text-tx3 uppercase">custom</span>
                      )}
                    </span>
                    {text ? <span className="text-[11px] text-tx3 [overflow-wrap:anywhere]">{text}</span> : null}
                  </button>
                );
              })}
            </div>
          )}
          {selected?.description ? (
            <p className="text-[12px] text-tx2 [overflow-wrap:anywhere]" data-testid="template-picked">
              {selected.description}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

/**
 * Settings › Templates: every template with what it brings; Show opens the bundle. Expert mode (VM-2843): New template,
 * Copy of any, Edit and Download of custom ones. Who may not change templates sees why.
 */
export function TemplatesSettings() {
  const templates = useTemplates();
  const [shown, setShown] = useState<ProjectTemplate | null>(null);
  const [deleting, setDeleting] = useState<ProjectTemplate | null>(null);
  const [editing, setEditing] = useState<ProjectTemplate | null>(null);
  const [creating, setCreating] = useState<{ copyOf?: ProjectTemplate } | null>(null);
  const expert = useKitMode() !== 'simple';
  const refusal = templateRefusal(useMe().data?.scope);
  const blocked = refusal ? { disabled: true, title: refusal } : {};
  const list = orderTemplates(templates.data ?? []);
  const custom = list.filter((t) => !t.builtin).length;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Card>
        <CardHeader
          title="Project templates"
          wrap
          right={
            templates.data ? (
              <span className="flex flex-wrap items-center gap-3">
                <span>{`${list.length - custom} built-in · ${custom} custom`}</span>
                {expert ? (
                  <Button kind="primary" onClick={() => setCreating({})} {...blocked}>
                    New template
                  </Button>
                ) : null}
              </span>
            ) : null
          }
        />
        <p className="border-b border-bd px-4 py-2.5 text-[12px] text-tx3">
          <span className="block max-w-[72ch]">
            A new project starts from a template: workspace files, repos, config, milestones, automations, skills and
            prompts. Save your own from a project's settings (General › Save as template)
            <ExpertOnly>
              {' '}
              or with <code className="font-mono text-tx2">vibem template save</code>
            </ExpertOnly>
            .
          </span>
          {expert && refusal ? <span className="mt-1 block text-tx2">{refusal}</span> : null}
        </p>
        {templates.error ? (
          <QueryLoadError what="the templates" q={templates} />
        ) : templates.isPending ? (
          <Note>Loading…</Note>
        ) : (
          <ul className="divide-y divide-bd">
            {list.map((t) => (
              <li key={t.name} className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3">
                <div className="min-w-0 flex-1 basis-[260px]">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="min-w-0 text-[13px] font-[650] [overflow-wrap:anywhere]">{t.title}</span>
                    <span className="font-mono text-[12px] text-tx3">{t.name}</span>
                    {t.builtin ? <Pill tone="tx3">built-in</Pill> : <Pill tone="blue">custom</Pill>}
                    {t.name === DEFAULT_TEMPLATE_NAME ? <Pill tone="tx3">default</Pill> : null}
                  </div>
                  {t.description ? (
                    <p className="mt-0.5 text-[13px] text-tx2 [overflow-wrap:anywhere]">{t.description}</p>
                  ) : null}
                  <p className="mt-0.5 text-[12px] text-tx3">
                    {bundleSummary(t)}
                    {!t.builtin && t.created_at ? ` · saved ${ago(t.updated_at ?? t.created_at)}` : ''}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button onClick={() => setShown(t)}>Show</Button>
                  {expert ? (
                    <Button label={`Copy ${t.name}`} onClick={() => setCreating({ copyOf: t })} {...blocked}>
                      Copy…
                    </Button>
                  ) : null}
                  {expert && !t.builtin ? (
                    <>
                      <Button label={`Edit ${t.name}`} onClick={() => setEditing(t)} {...blocked}>
                        Edit…
                      </Button>
                      <Button
                        label={`Download ${t.name}`}
                        onClick={() => downloadText(`${t.name}.template.json`, templateFileText(t), 'application/json')}
                      >
                        Download
                      </Button>
                    </>
                  ) : null}
                  {t.builtin ? null : (
                    <Button kind="danger" onClick={() => setDeleting(t)} {...blocked}>
                      Delete…
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {shown ? <TemplateDialog template={shown} onClose={() => setShown(null)} /> : null}
      {editing ? <EditTemplateDialog template={editing} onClose={() => setEditing(null)} /> : null}
      {creating ? <NewTemplateDialog templates={list} {...creating} onClose={() => setCreating(null)} /> : null}
      {deleting ? <DeleteTemplateDialog template={deleting} onClose={() => setDeleting(null)} /> : null}
    </div>
  );
}

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (!count) return null;
  return (
    <section className="mt-3 first:mt-0">
      <h3 className="mb-1 text-[11px] font-semibold tracking-wide text-tx3 uppercase">{`${title} · ${count}`}</h3>
      {children}
    </section>
  );
}

const LABEL = 'flex flex-col gap-1 text-[12px] text-tx2';

const PRE =
  'max-h-[240px] overflow-auto rounded-md border border-bd bg-bg p-2 font-mono text-[11px] whitespace-pre-wrap text-tx2 [overflow-wrap:anywhere]';

/** The bundle of one template: files (expandable), repos, milestones, config, automations, skills, prompts. */
export function TemplateDialog({ template: t, onClose }: { template: ProjectTemplate; onClose: () => void }) {
  const b = t.bundle;
  const configKeys = Object.keys(b.config);
  return (
    <Dialog
      title={`Template ${t.name}`}
      size="wide"
      onClose={onClose}
      actions={<Button onClick={onClose}>Close</Button>}
    >
      <p className="text-tx [overflow-wrap:anywhere]">
        <span className="font-[650]">{t.title}</span> {t.builtin ? '· built-in' : '· custom'}
      </p>
      {t.description ? <p className="mt-0.5 [overflow-wrap:anywhere]">{t.description}</p> : null}
      <p className="mt-0.5 mb-3 text-[12px] text-tx3">
        {bundleSummary(t)}
        {!t.builtin && t.created_by ? ` · saved by ${t.created_by}` : ''}
      </p>
      <Section title="Workspace files" count={b.files.length}>
        <ul className="flex flex-col gap-1">
          {b.files.map((f) => (
            <li key={f.path}>
              <details>
                <summary className="cursor-pointer font-mono text-[12px] text-tx [overflow-wrap:anywhere]">
                  {f.path}
                </summary>
                <pre className={`mt-1 ${PRE}`}>{f.content || '(empty)'}</pre>
              </details>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Extra repos" count={b.repos.length}>
        <ul className="flex flex-col gap-0.5">
          {b.repos.map((r) => (
            <li key={r.name} className="[overflow-wrap:anywhere]">
              <span className="font-mono text-tx">{r.name}</span> · {r.role}
              {r.path ? ` · ${r.path}` : ''}
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Milestones" count={b.milestones.length}>
        <ol className="flex list-decimal flex-col gap-1 pl-5">
          {b.milestones.map((m, i) => (
            <li key={`${i}-${m.title}`} className="[overflow-wrap:anywhere]">
              <span className="text-tx">{m.title}</span>
              {m.acceptance.length ? (
                <ul className="list-disc pl-4 text-[12px] text-tx3">
                  {m.acceptance.map((a, j) => (
                    <li key={j}>{a}</li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ol>
      </Section>
      <Section title="Config" count={configKeys.length}>
        <pre className={PRE}>{JSON.stringify(b.config, null, 2)}</pre>
      </Section>
      <Section title="Automations" count={b.automations.length}>
        <pre className={PRE}>{JSON.stringify(b.automations, null, 2)}</pre>
      </Section>
      <Section title="Skills" count={b.skills.length}>
        <ul className="flex flex-col gap-1">
          {b.skills.map((s, i) => (
            <li key={i}>
              <details>
                <summary className="cursor-pointer text-[12px] text-tx [overflow-wrap:anywhere]">
                  {skillName(s.content) ?? `Skill ${i + 1}`}
                </summary>
                <pre className={`mt-1 ${PRE}`}>{s.content}</pre>
              </details>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Prompts" count={b.prompts.length}>
        <ul className="flex flex-col gap-1">
          {b.prompts.map((p) => (
            <li key={p.name}>
              <details>
                <summary className="cursor-pointer font-mono text-[12px] text-tx [overflow-wrap:anywhere]">
                  {p.name}
                </summary>
                <pre className={`mt-1 ${PRE}`}>{p.body}</pre>
              </details>
            </li>
          ))}
        </ul>
      </Section>
    </Dialog>
  );
}

function DeleteTemplateDialog({ template, onClose }: { template: ProjectTemplate; onClose: () => void }) {
  const qc = useQueryClient();
  const del = useMutation({
    mutationFn: () => api.ops.deleteTemplate({ params: { name: template.name } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: TEMPLATES_KEY });
      onClose();
    },
  });
  return (
    <Dialog
      title={`Delete template ${template.name}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={del.isPending} onClick={() => del.mutate()}>
            {del.isPending ? 'Deleting…' : 'Delete'}
          </Button>
        </>
      }
    >
      <p>Projects already created from it keep everything they got. New projects can no longer start from it.</p>
      {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
    </Dialog>
  );
}

/** Project settings › General: Save as template (its config, milestones, automations, skills, prompts). */
export function SaveAsTemplateRow({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<ProjectTemplate | null>(null);
  return (
    <ActionRow
      title="Save as template"
      text={
        saved ? (
          <>
            Saved as <span className="font-mono text-tx">{saved.name}</span> ({bundleSummary(saved)}).{' '}
            <Link to="/settings/templates" className="text-blue hover:underline">
              All templates
            </Link>
          </>
        ) : (
          'New projects can start from this one. Secret values are never copied.'
        )
      }
      action={<Button onClick={() => setOpen(true)}>Save as template…</Button>}
    >
      {open ? (
        <SaveAsTemplateDialog
          project={project}
          onClose={() => setOpen(false)}
          onSaved={(t) => {
            setSaved(t);
            setOpen(false);
          }}
        />
      ) : null}
    </ActionRow>
  );
}

export function SaveAsTemplateDialog({
  project,
  onClose,
  onSaved,
}: {
  project: Project;
  onClose: () => void;
  onSaved: (t: ProjectTemplate) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(() => templateNameFrom(project.slug));
  const [title, setTitle] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [replace, setReplace] = useState(false);
  const [files, setFiles] = useState<Draft['files']>([]);
  const added = useFormProblems(fileProblems(files));
  const valid = TEMPLATE_NAME_RE.test(name);
  const save = useMutation({
    mutationFn: () =>
      api.ops.saveProjectTemplate({
        params: { id: project.id },
        body: {
          name,
          ...(title.trim() ? { title: title.trim() } : {}),
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(files.length ? { add_files: files.map(({ path, content }) => ({ path, content })) } : {}),
          ...(replace ? { replace: true } : {}),
        },
      }) as Promise<ProjectTemplate>,
    onSuccess: (t) => {
      void qc.invalidateQueries({ queryKey: TEMPLATES_KEY });
      onSaved(t);
    },
  });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (valid && !save.isPending) added.attempt(() => save.mutate());
  };
  return (
    <Dialog
      title="Save as template"
      size="form"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!valid || save.isPending} onClick={() => submit()}>
            {save.isPending ? 'Saving…' : 'Save template'}
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-3">
        <p>
          It takes the project's config, milestones, automations, skills, prompts and the workspace files (rules,
          Dockerfile, setup).
        </p>
        <label className={LABEL}>
          Name
          <input
            className={`${INPUT} font-mono`}
            value={name}
            maxLength={40}
            autoFocus
            aria-invalid={!valid}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {!valid ? (
          <p className="-mt-2 text-[12px] text-red" role="alert">
            Lower-case letters, digits and "-", starting with a letter (at most 40).
          </p>
        ) : null}
        <label className={LABEL}>
          Title
          <input className={INPUT} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className={LABEL}>
          Description
          <textarea
            className={AREA}
            value={description}
            rows={2}
            placeholder="What projects is it for?"
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
          Replace a custom template of this name
        </label>
        <ExpertOnly>
          <div ref={added.form.ref} onBlur={added.form.onBlur} className="flex min-w-0 flex-col gap-2">
            <FileList
              title="Added files"
              empty="Files of your own, on top of the project's workspace files."
              files={files}
              onChange={setFiles}
            />
            {added.shown ? <ErrorLine className="text-[12px]">{added.shown.text}</ErrorLine> : null}
          </div>
        </ExpertOnly>
        <p className="text-[12px] text-tx3">
          Workspace files come from the workspace repo's merge branch. Machine settings (danger switches, full access,
          test machines) and MCP server definitions are not copied.
        </p>
        {save.error ? <ErrorLine>{saveErrorMessage(save.error, name)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
