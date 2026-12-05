/**
 * The search box of the Settings pages (task 549): matches setting labels, keys, descriptions and values plus the
 * settings sections; each result says where it lives and links there — on a project page both "This project" and
 * "Platform". Following a result clears the box; the page jumps to the key (`?setting=`), opening Advanced if needed.
 */
import { Search, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { Card } from './kit.js';
import { platformHref, projectHref, searchSettings } from './settingsSearch.js';

export function SettingsSearch({
  project,
  valueOf,
}: {
  /** On a project's Settings page: its slug and name. */
  project?: { slug: string; name: string } | undefined;
  valueOf?: ((path: string) => unknown) | undefined;
}) {
  const [q, setQ] = useState('');
  const hits = searchSettings(q, valueOf);
  const done = () => setQ('');
  const link =
    'inline-flex h-7 items-center rounded-md border border-bd px-2 text-[12px] text-tx hover:bg-s2 max-md:h-9';
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <label className="relative flex min-w-0 items-center">
        <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-2.5 text-tx3" />
        <input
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
            onClick={done}
            className="absolute right-2 text-tx3 hover:text-tx"
          >
            <X size={14} aria-hidden="true" />
          </button>
        ) : null}
      </label>
      {q.trim().length >= 2 ? (
        <Card>
          {hits.length === 0 ? (
            <p className="px-4 py-3 text-[13px] text-tx3">{`No settings match “${q.trim()}”.`}</p>
          ) : (
            <ul aria-label="Settings search results" className="divide-y divide-bd">
              {hits.map((h) => {
                const here = project ? projectHref(h, project.slug) : platformHref(h);
                return (
                  <li
                    key={`${h.kind}:${h.id}`}
                    className="flex min-w-0 flex-col gap-1 px-4 py-2 md:flex-row md:items-center md:gap-3"
                  >
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="text-[13px] text-tx">
                        {h.label}
                        <span className="ml-2 text-[11px] text-tx3">
                          {h.where}
                          {/* No 'Advanced · Advanced' for keys of the Advanced group (VM-731). */}
                          {h.advanced && h.kind === 'setting' && h.where !== 'Advanced' ? ' · Advanced' : ''}
                        </span>
                      </span>
                      {h.kind === 'setting' ? (
                        <span className="truncate font-mono text-[11px] text-tx3">{h.id}</span>
                      ) : null}
                      {h.kind === 'setting' && h.description ? (
                        <span className="line-clamp-2 text-[12px] text-tx3">{h.description}</span>
                      ) : null}
                    </div>
                    <span className="flex shrink-0 flex-wrap gap-1.5">
                      {project && here ? (
                        <Link to={here} onClick={done} className={link}>
                          {project.name}
                        </Link>
                      ) : null}
                      <Link to={platformHref(h)} onClick={done} className={link}>
                        {project ? 'Platform' : 'Open'}
                      </Link>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      ) : null}
    </div>
  );
}
