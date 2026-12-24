/** Search one entry (a task, an inbox item) by the words of its title and pick it; the pick shows in place of the field. */
import { useState, type ReactNode } from 'react';
import { errorMessage } from '../../lib/api.js';
import { ErrorLine } from '../../ui/kit.js';
import { isImeKey } from '../../ui/ime.js';

/** How many matches the search lists. */
const MATCHES = 6;

export interface PickEntry {
  id: string;
  /** Before the title in mono: a task's key. */
  lead?: string | undefined;
  title: string;
  /** After the title: the status. */
  end?: ReactNode;
}

const field =
  'h-9 w-full min-w-0 rounded-md border bg-bg px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:min-h-11';

export function SearchPick({
  id,
  pick,
  onPick,
  search,
  loaded,
  error,
  what,
  placeholder,
  changeLabel,
  none,
  initialQuery = '',
  invalid = null,
  testId,
}: {
  /** Of the field (its label's `htmlFor`). */
  id: string;
  pick: PickEntry | null;
  onPick: (id: string | null) => void;
  /** The entries a query finds, best first; what an empty query returns is listed at once. */
  search: (query: string) => PickEntry[];
  loaded: boolean;
  error: unknown;
  /** Plural of what is searched: "tasks". */
  what: string;
  placeholder: string;
  /** Accessible name of the Change button. */
  changeLabel?: string | undefined;
  /** Shown when nothing matches. */
  none: string;
  initialQuery?: string;
  /** The validation message shown under the field (id `<id>-err`). */
  invalid?: string | null;
  testId?: string;
}) {
  const [query, setQuery] = useState(initialQuery);
  if (pick)
    return (
      <div
        className="flex min-w-0 items-center gap-2 rounded-md border border-bd bg-bg px-2.5 py-1.5 text-[13px] max-md:py-0"
        data-testid={testId}
      >
        {pick.lead ? <span className="shrink-0 font-mono text-[12px] text-tx3">{pick.lead}</span> : null}
        <span className="min-w-0 flex-1 truncate" title={pick.title}>
          {pick.title}
        </span>
        <button
          type="button"
          id={id}
          aria-label={changeLabel}
          className="shrink-0 text-blue hover:underline max-md:min-h-11 max-md:px-2"
          onClick={() => onPick(null)}
        >
          Change
        </button>
      </div>
    );
  const found = search(query);
  return (
    <>
      <input
        id={id}
        type="search"
        autoComplete="off"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        // Enter in the search picks the only match; it never sends the form around it.
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || isImeKey(e)) return;
          e.preventDefault();
          if (query.trim() && found.length === 1) onPick(found[0]!.id);
        }}
        placeholder={placeholder}
        className={`${field} ${invalid ? 'border-red' : 'border-bd'}`}
        {...(invalid ? { 'aria-invalid': true, 'aria-describedby': `${id}-err` } : {})}
      />
      {error && !loaded ? (
        <ErrorLine className="text-[12px]">{`Could not load the ${what}: ${errorMessage(error)}`}</ErrorLine>
      ) : !loaded ? (
        query.trim() ? (
          <p className="text-[12px] text-tx3">{`Loading the ${what}…`}</p>
        ) : null
      ) : found.length ? (
        <ul aria-label={`Matching ${what}`} className="flex flex-col">
          {found.slice(0, MATCHES).map((e) => (
            <li key={e.id}>
              <button
                type="button"
                onClick={() => onPick(e.id)}
                className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded px-1.5 text-start text-[13px] hover:bg-s2 max-md:min-h-11"
              >
                {e.lead ? <span className="shrink-0 font-mono text-[12px] text-tx3">{e.lead}</span> : null}
                <span className="min-w-0 flex-1 truncate" title={e.title}>
                  {e.title}
                </span>
                {e.end}
              </button>
            </li>
          ))}
          {found.length > MATCHES ? (
            <li className="px-1.5 text-[12px] text-tx3">{`${found.length - MATCHES} more: type more of the title`}</li>
          ) : null}
        </ul>
      ) : query.trim() ? (
        <p className="text-[12px] text-tx3">{none}</p>
      ) : null}
    </>
  );
}
