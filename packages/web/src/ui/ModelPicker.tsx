/**
 * Model picker (task 560): a searchable dropdown over the maintained model catalog (`MODEL_CATALOG` in
 * `@vibem/shared`), grouped by provider with short hints, that also takes any other model id or a CLI alias
 * (`opus`). An id that is not in the catalog is kept with a warning — the run checks it when it starts; a retired one
 * (`RETIRED_MODELS`, VM-1725) names its replacement. New Claude models the master read from the provider are listed
 * too, marked "from the provider" (`useModelCatalog`, VM-2218).
 */
import {
  MODEL_CATALOG,
  PROVIDER_NAMES,
  findModel,
  retiredModel,
  retiredModelNotice,
  searchModels,
  type CatalogModel,
  type Provider,
} from '@vibem/shared';
import { Check, ChevronDown } from 'lucide-react';
import { useModelCatalog } from './modelCatalog.js';
import { useMenuPlacement } from './useMenuPlacement.js';
import { isImeKey } from './ime.js';
import { useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';

/** The list's height where the window has the room; else it takes what there is, on the side with more (VM-2811). */
const LIST_PX = 300;

type Option = { kind: 'model'; model: CatalogModel } | { kind: 'custom'; id: string };

/** What the picker lists for a query: matching catalog models, then "use <typed id>" if it is not one of them. */
export function modelOptions(
  query: string,
  provider?: Provider | null,
  catalog: readonly CatalogModel[] = MODEL_CATALOG,
): Option[] {
  const typed = query.trim();
  const found: Option[] = searchModels(typed, provider, catalog).map((model) => ({ kind: 'model', model }));
  if (typed && !findModel(typed, provider, catalog)) found.push({ kind: 'custom', id: typed });
  return found;
}

/** The line under the picker: the model's name and hint, or a warning for an id the catalog does not know. */
export function modelNote(
  value: string,
  provider?: Provider | null,
  catalog: readonly CatalogModel[] = MODEL_CATALOG,
): { text: string; warn: boolean } | null {
  const v = value.trim();
  if (!v) return null;
  const m = findModel(v, provider, catalog);
  if (m) {
    const effort = m.defaultEffort ? ` · default effort ${m.defaultEffort}` : '';
    return { text: `${m.name} · ${m.hint}${effort}`, warn: false };
  }
  // A retired model (VM-1725) left the catalog; a config that still names one says so and what replaces it.
  const retired = retiredModel(v);
  if (retired) return { text: `${retiredModelNotice(retired)}.`, warn: true };
  const other = findModel(v, null, catalog);
  if (other && provider) {
    return {
      text: `${other.name} is a ${PROVIDER_NAMES[other.provider]} model, not ${PROVIDER_NAMES[provider]}`,
      warn: true,
    };
  }
  return { text: 'Not in the model catalog — kept as typed and checked when the next run starts.', warn: true };
}

/** Index of the option holding the current value (its id or alias), 0 if none. */
function currentIndex(options: Option[], value: string, catalog: readonly CatalogModel[]): number {
  const m = findModel(value, null, catalog);
  const i = m ? options.findIndex((o) => o.kind === 'model' && o.model.id === m.id) : -1;
  return Math.max(0, i);
}

export function ModelPicker({
  value,
  onChange,
  provider,
  label,
  placeholder,
  disabled,
  className = '',
  inputClassName = '',
  compact = false,
}: {
  value: string;
  onChange: (v: string) => void;
  /** Only this provider's models (the sibling `provider` setting); all providers, grouped, when not given. */
  provider?: Provider | null | undefined;
  label: string;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  className?: string;
  inputClassName?: string;
  /** For tables (VM-2775): the hint of a known model is the field's hover title, only a warning takes a line. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // Opening lists every model; only what the owner types filters (the current value would match only itself).
  const [typed, setTyped] = useState(false);
  const [active, setActive] = useState(0);
  const catalog = useModelCatalog();
  const listId = useId();
  const { button: input, menu: list, style } = useMenuPlacement<HTMLInputElement, HTMLUListElement>(open, LIST_PX);
  const options = useMemo(() => modelOptions(typed ? value : '', provider, catalog), [typed, value, provider, catalog]);
  const note = modelNote(value, provider, catalog);
  const currentId = findModel(value, provider, catalog)?.id;
  const pick = (o: Option) => {
    onChange(o.kind === 'model' ? o.model.id : o.id);
    setOpen(false);
    setTyped(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setActive((a) => (options.length ? (a + d + options.length) % options.length : 0));
    } else if (e.key === 'Enter' && open && options[active]) {
      e.preventDefault();
      pick(options[active]);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };
  const optionId = (i: number) => `${listId}-o${i}`;
  // The chosen option stays in sight in a list that scrolls: the current model on opening, then the arrow keys.
  useEffect(() => {
    if (open) document.getElementById(`${listId}-o${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, listId]);
  let lastProvider: Provider | null = null;
  return (
    <span className={`relative flex min-w-0 flex-col gap-1 ${className}`}>
      <span className="relative flex min-w-0 items-center">
        <input
          ref={input}
          role="combobox"
          aria-label={label}
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && options[active] ? optionId(active) : undefined}
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
          value={value}
          title={compact && note && !note.warn ? note.text : undefined}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => {
            onChange(e.target.value);
            setTyped(true);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => {
            setTyped(false);
            setActive(currentIndex(modelOptions('', provider, catalog), value, catalog));
          }}
          onClick={() => setOpen((o) => !o)}
          onBlur={() => {
            setOpen(false);
            setTyped(false);
          }}
          onKeyDown={onKeyDown}
          className={`w-full pr-8 font-mono ${inputClassName}`}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label={`${label}: show models`}
          disabled={disabled}
          onMouseDown={(e) => {
            e.preventDefault();
            input.current?.focus();
            setOpen((o) => !o);
          }}
          className="absolute right-1 flex h-6 w-6 items-center justify-center rounded text-tx3 hover:text-tx"
        >
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {open ? (
          <ul
            ref={list}
            id={listId}
            role="listbox"
            aria-label={`${label} options`}
            style={style}
            className="z-30 overflow-y-auto rounded-md border border-bd bg-s1 py-1 text-[13px] shadow-lg"
          >
            {options.length === 0 ? <li className="px-3 py-2 text-tx3">Type a model id</li> : null}
            {options.map((o, i) => {
              const head =
                o.kind === 'model' && !provider && o.model.provider !== lastProvider ? o.model.provider : null;
              if (o.kind === 'model') lastProvider = o.model.provider;
              return (
                <li key={o.kind === 'model' ? o.model.id : `custom:${o.id}`} role="presentation">
                  {head ? (
                    <div className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wide text-tx3 uppercase">
                      {PROVIDER_NAMES[head]}
                    </div>
                  ) : null}
                  <div
                    id={optionId(i)}
                    role="option"
                    aria-selected={i === active}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => pick(o)}
                    className={`flex cursor-pointer flex-col px-3 py-1.5 ${i === active ? 'bg-s2' : ''}`}
                  >
                    {o.kind === 'model' ? (
                      <>
                        <span className="flex items-baseline gap-2">
                          <span className="font-mono text-tx">{o.model.id}</span>
                          {o.model.id === currentId ? (
                            <Check size={13} className="self-center text-ac" aria-label="current" />
                          ) : null}
                          {o.model.aliases.length ? (
                            <span className="font-mono text-[11px] text-tx3">{o.model.aliases.join(', ')}</span>
                          ) : null}
                        </span>
                        <span className="text-[11px] text-tx2">{o.model.hint}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-tx">
                          Use <span className="font-mono">{o.id}</span>
                        </span>
                        <span className="text-[11px] text-tx3">not in the catalog — checked on the next run</span>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </span>
      {note && (note.warn || !compact) ? (
        <span
          className={`text-[11px] ${note.warn ? 'text-yellow' : 'text-tx3'}`}
          role={note.warn ? 'status' : undefined}
        >
          {note.text}
        </span>
      ) : null}
    </span>
  );
}
