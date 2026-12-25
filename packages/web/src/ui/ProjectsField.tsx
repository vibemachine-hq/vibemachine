/**
 * The one way a form chooses projects (VM-2812): `All projects | Selected`, and with Selected a search field that adds
 * projects by name as removable tags. Used by integrations, git providers, AI accounts, node mounts and variables,
 * devices and secrets (which have no "all").
 *
 * Most of these store "all" as an empty list. Selected with nothing chosen would then allow every project, so their
 * forms must not save while {@link noneChosen}, and leave `none` out: the field then says what to do.
 */
import { X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Segmented } from '../pages/controls.js';
import { INPUT } from './fields.js';
import { isImeKey } from './ime.js';
import { useProjects } from './projects.js';
import { useMenuPlacement } from './useMenuPlacement.js';

/** `selected` is kept while `all` is on: switching there and back loses nothing. */
export interface ProjectChoice {
  all: boolean;
  /** Project ids. */
  selected: readonly string[];
}

/** The choice behind a stored list whose empty value means all projects. */
export const choiceOf = (ids: readonly string[]): ProjectChoice => ({ all: ids.length === 0, selected: ids });

/** The list to store where empty means all projects. Only valid when not {@link noneChosen}. */
export const allowedIds = (c: ProjectChoice): string[] => (c.all ? [] : [...c.selected]);

export const noneChosen = (c: ProjectChoice): boolean => !c.all && c.selected.length === 0;

/** What a form says about an empty choice it cannot store. */
export const CHOOSE_PROJECTS = 'No project chosen: add one, or pick All projects.';

type Named = { id: string; name: string; slug: string };

/** A project's name; one that is not in the list (deleted) by the end of its id. */
export const projectName = (id: string, projects: readonly Named[] | undefined): string =>
  projects?.find((p) => p.id === id)?.name ?? id.slice(-6);

/** The projects a search lists: not chosen yet, name (or slug) contains the text. */
export function projectMatches<P extends Named>(projects: readonly P[], chosen: readonly string[], text: string): P[] {
  const t = text.trim().toLowerCase();
  return projects.filter(
    (p) => !chosen.includes(p.id) && (p.name.toLowerCase().includes(t) || p.slug.toLowerCase().includes(t)),
  );
}

const MODES = ['all', 'selected'] as const;

export function ProjectsField({
  choice,
  onChange,
  legend = 'Projects',
  withAll = true,
  none,
  note,
}: {
  choice: ProjectChoice;
  onChange: (next: ProjectChoice) => void;
  legend?: string;
  /** False where "all projects" does not exist (a secret). */
  withAll?: boolean;
  /** What nothing chosen means, after "No project chosen: "; without it the form cannot be saved that way. */
  none?: string;
  /** Replaces the line under the field. */
  note?: ReactNode;
}) {
  const projects = useProjects().data?.filter((p) => !p.internal);
  const { selected } = choice;
  const pick = (ids: readonly string[]) => onChange({ all: false, selected: ids });
  const line = note ?? (noneChosen(choice) ? (none ? `No project chosen: ${none}` : CHOOSE_PROJECTS) : null);
  return (
    // min-w-0: a fieldset is min-content wide by default, so long names would not wrap (VM-1088).
    <fieldset className="flex min-w-0 flex-col gap-1.5" aria-label={legend}>
      <legend className="mb-1 text-[12px] text-tx2">{legend}</legend>
      {withAll ? (
        <div>
          <Segmented
            label={`${legend}: all or selected`}
            value={choice.all ? 'all' : 'selected'}
            options={MODES}
            labels={{ all: 'All projects', selected: 'Selected' }}
            onChange={(m) => onChange({ ...choice, all: m === 'all' })}
          />
        </div>
      ) : null}
      {withAll && choice.all ? null : <SelectedProjects projects={projects} selected={selected} onChange={pick} />}
      {line ? (
        <p
          role="status"
          className={`text-[12px] [overflow-wrap:anywhere] ${noneChosen(choice) && !none && !note ? 'text-yellow' : 'text-tx2'}`}
        >
          {line}
        </p>
      ) : null}
    </fieldset>
  );
}

function SelectedProjects({
  projects,
  selected,
  onChange,
}: {
  projects: readonly Named[] | undefined;
  selected: readonly string[];
  onChange: (ids: readonly string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const tags = useRef<HTMLUListElement>(null);
  const options = projectMatches(projects ?? [], selected, text);
  // A new tag moves the field down, a search shortens the list: both place the open list again.
  const {
    button: input,
    menu: list,
    style,
  } = useMenuPlacement<HTMLInputElement, HTMLUListElement>(open, 300, `${selected.join()} ${options.length}`);
  const at = Math.min(active, options.length - 1);
  const add = (id: string) => {
    onChange([...selected, id]);
    setText('');
    setActive(0);
    // Left open it could cover the form's buttons; typing, a click or an arrow key opens it again.
    setOpen(false);
  };
  // A new tag is in sight when the tags scroll.
  useEffect(() => {
    if (tags.current) tags.current.scrollTop = tags.current.scrollHeight;
  }, [selected.length]);
  useEffect(() => {
    if (open) document.getElementById(`${listId}-o${at}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, at, listId]);
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) setOpen(true);
      else if (options.length) setActive((at + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
    } else if (e.key === 'Enter' && (open || text.trim())) {
      // Never the form's submit while a project is being looked for.
      e.preventDefault();
      if (open && options[at]) add(options[at].id);
      else setOpen(true);
    } else if (e.key === 'Escape' && open) {
      // Closes the list, not the dialog around it.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };
  return (
    <>
      {selected.length ? (
        <ul ref={tags} aria-label="Chosen projects" className="flex max-h-32 min-w-0 flex-wrap gap-1.5 overflow-y-auto">
          {selected.map((id) => {
            const name = projectName(id, projects);
            return (
              <li
                key={id}
                className="inline-flex min-h-7 max-w-full min-w-0 items-center gap-1 rounded bg-s3 pr-1 pl-2 text-[13px] text-tx max-md:min-h-11"
              >
                <span className="min-w-0 truncate" title={name}>
                  {name}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${name}`}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
                  onClick={() => {
                    onChange(selected.filter((x) => x !== id));
                    input.current?.focus();
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <input
        ref={input}
        role="combobox"
        aria-label="Add a project"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && options[at] ? `${listId}-o${at}` : undefined}
        autoComplete="off"
        spellCheck={false}
        value={text}
        placeholder="Add a project by name"
        className={INPUT}
        onChange={(e) => {
          setText(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      {open ? (
        <ul
          ref={list}
          id={listId}
          role="listbox"
          aria-label="Projects to add"
          style={style}
          className="z-30 overflow-y-auto rounded-md border border-bd bg-s1 py-1 text-[13px] shadow-lg"
        >
          {options.length === 0 ? (
            <li className="px-3 py-2 text-tx3">
              {!projects
                ? 'Loading projects…'
                : text.trim()
                  ? 'No other project has this name.'
                  : projects.length
                    ? 'Every project is chosen.'
                    : 'No projects yet.'}
            </li>
          ) : null}
          {options.map((p, i) => (
            <li
              key={p.id}
              id={`${listId}-o${i}`}
              role="option"
              aria-selected={i === at}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => add(p.id)}
              className={`cursor-pointer px-3 py-1.5 [overflow-wrap:anywhere] text-tx max-md:py-3 ${i === at ? 'bg-s2' : ''}`}
            >
              {p.name}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
