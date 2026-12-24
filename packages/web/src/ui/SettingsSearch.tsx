/**
 * The search box of the Settings pages (task 549): matches setting labels, keys, descriptions and values plus the
 * settings sections; each result says where it lives and links there. Following a result clears the box; the page
 * jumps to the key (`?setting=`), opening Advanced if needed. On a project's Settings page (VM-1020) it finds only
 * what the project can set — each key marked "set here" or "inherited" — and "Search in platform settings" takes the
 * query to the platform's Settings page (`/settings?q=`), whose box starts with it.
 */
import type { ConfigLayer } from '@vibem/shared';
import { Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Card } from './kit.js';
import { platformHref, platformSearchHref, projectHref, searchSettings } from './settingsSearchModel.js';

/** Results listed at first; the rest on demand. */
export const SEARCH_LIMIT = 20;

/** A hit: the whole row is its link. */
const HIT = 'flex min-w-0 flex-col justify-center px-4 py-2';

export function SettingsSearch({
  project,
  valueOf,
  sourceOf,
  phone,
}: {
  /** On a project's Settings page: its slug and name. */
  project?: { slug: string; name: string } | undefined;
  valueOf?: ((path: string) => unknown) | undefined;
  /**
   * On a project's page: the layer a key's value comes from (`project` = set here), undefined for keys its config
   * does not list. Without it every key a project may set is searched.
   */
  sourceOf?: ((path: string) => ConfigLayer | undefined) | undefined;
  /** Phones fold the box behind an icon of the page (VM-2779): shown and focused while `open`. */
  phone?: { open: boolean; onClose: () => void } | undefined;
}) {
  const [params] = useSearchParams();
  // The platform page starts with the query a project page handed over (`?q=`).
  const [q, setQ] = useState(() => (project ? '' : (params.get('q') ?? '')));
  const found = searchSettings(
    q,
    valueOf,
    Infinity,
    project
      ? {
          project: true,
          ...(sourceOf ? { listed: (p: string) => sourceOf(p) !== undefined } : {}),
        }
      : {},
  );
  // A cut list says so (VM-2595); "Show all" holds for the query it was clicked on.
  const [wholeFor, setWholeFor] = useState<string | null>(null);
  const hits = wholeFor === q ? found : found.slice(0, SEARCH_LIMIT);
  const done = () => {
    setQ('');
    phone?.onClose();
  };
  const input = useRef<HTMLInputElement>(null);
  const opened = useRef(phone?.open ?? false);
  useEffect(() => {
    if (phone?.open && !opened.current) input.current?.focus();
    opened.current = phone?.open ?? false;
  }, [phone?.open]);
  const toPlatform = project ? (
    <Link
      to={platformSearchHref(q)}
      className="text-[12px] text-blue hover:underline"
      data-testid="settings-search-platform"
    >
      Search in platform settings
    </Link>
  ) : null;
  return (
    <div className={`flex min-w-0 flex-col gap-2 ${phone && !phone.open ? 'max-md:hidden' : ''}`}>
      <label className="relative flex min-w-0 items-center">
        <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-2.5 text-tx3" />
        <input
          ref={input}
          type="search"
          aria-label="Search settings"
          // Short on every width (VM-731: the project name made it cut mid-word on phones); the results say where.
          placeholder="Search settings…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && done()}
          className="h-9 w-full min-w-0 rounded-md border border-bd bg-s1 pr-8 pl-8 [&::-webkit-search-cancel-button]:hidden text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11"
        />
        {q ? (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => setQ('')}
            className="absolute right-2 text-tx3 hover:text-tx"
          >
            <X size={14} aria-hidden="true" />
          </button>
        ) : null}
      </label>
      {q.trim().length >= 2 ? (
        <Card>
          {hits.length === 0 ? (
            <p className="px-4 py-3 text-[13px] text-tx3">
              {project ? `No settings of this project match “${q.trim()}”. ` : `No settings match “${q.trim()}”.`}
              {toPlatform}
            </p>
          ) : (
            <>
              <ul aria-label="Settings search results" className="divide-y divide-bd">
                {hits.map((h) => {
                  const here = project ? projectHref(h, project.slug) : platformHref(h);
                  const source = project && h.kind === 'setting' ? sourceOf?.(h.id) : undefined;
                  const body = (
                    <>
                      {/* Phones: name and group on one line, one line of description, no key (VM-2798). */}
                      <span className="flex min-w-0 items-baseline gap-2 text-[13px] text-tx md:flex-wrap">
                        <span className="min-w-0 max-md:max-w-[75%] max-md:shrink-0 max-md:truncate">{h.label}</span>
                        <span className="min-w-0 text-[11px] text-tx3 max-md:truncate">
                          {h.where}
                          {/* The keys of Internal tuning have their own section, not the Advanced view (VM-1731). */}
                          {h.advanced && h.kind === 'setting' && h.where !== 'Internal tuning' ? ' · Advanced' : ''}
                        </span>
                        {source ? (
                          <span
                            data-testid="settings-search-source"
                            className={`shrink-0 text-[11px] ${source === 'project' ? 'text-blue' : 'text-tx3'}`}
                          >
                            {source === 'project' ? 'set here' : 'inherited'}
                          </span>
                        ) : null}
                      </span>
                      {h.kind === 'setting' ? (
                        <span className="truncate font-mono text-[11px] text-tx3 max-md:hidden">{h.id}</span>
                      ) : null}
                      {h.kind === 'setting' && h.description ? (
                        <span className="line-clamp-1 text-[12px] text-tx3 md:line-clamp-2">{h.description}</span>
                      ) : null}
                    </>
                  );
                  return (
                    <li key={`${h.kind}:${h.id}`}>
                      {here ? (
                        <Link
                          to={here}
                          onClick={done}
                          className={`${HIT} hover:bg-s2 focus-visible:-outline-offset-2 max-md:min-h-11`}
                        >
                          {body}
                        </Link>
                      ) : (
                        <div className={HIT}>{body}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {hits.length < found.length ? (
                <p
                  role="status"
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-bd px-4 py-2 text-[12px] text-tx3"
                >
                  {`The first ${hits.length} of ${found.length} results. Type more to narrow them down.`}
                  <button
                    type="button"
                    onClick={() => setWholeFor(q)}
                    className="text-blue hover:underline max-md:min-h-11"
                  >
                    {`Show all ${found.length}`}
                  </button>
                </p>
              ) : null}
              {toPlatform ? <p className="border-t border-bd px-4 py-2">{toPlatform}</p> : null}
            </>
          )}
        </Card>
      ) : null}
    </div>
  );
}
