import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import glossary from './glossary.json';

export type GlossaryKey = keyof typeof glossary;

/** A short, keyboard and touch friendly definition with a route to the full glossary entry. */
export function GlossaryTerm({ term, children }: { term: GlossaryKey; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const visible = open || hovered;
  const entry = glossary[term];
  const id = `glossary-hint-${useId().replaceAll(':', '')}-${term.replaceAll(' ', '-')}`;
  return (
    <span
      className="group relative inline"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        aria-describedby={visible ? id : undefined}
        aria-expanded={visible}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
        className="rounded-sm underline decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-blue"
      >
        {children ?? entry.label}
      </button>
      {visible ? (
        <span
          id={id}
          role="tooltip"
          className="absolute bottom-full left-0 z-50 mb-2 block w-64 max-w-[min(18rem,80vw)] rounded-md border border-bd bg-s1 p-3 text-left text-xs leading-relaxed text-tx shadow-xl"
        >
          <span className="block">{entry.description}</span>
          <Link
            to={`/glossary#${term.replaceAll(' ', '-')}`}
            onClick={(event) => event.stopPropagation()}
            className="mt-1 inline-block text-blue hover:underline"
          >
            Read in glossary
          </Link>
        </span>
      ) : null}
    </span>
  );
}

/** Add hints to ordinary UI copy without changing the source text or its punctuation. */
export function GlossaryText({ children }: { children: string }) {
  const terms = (Object.keys(glossary) as GlossaryKey[]).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `\\b(${terms.map((term) => `${escapeRegex(term)}${term.endsWith('s') ? '' : 's?'}`).join('|')})\\b`,
    'gi',
  );
  const out: ReactNode[] = [];
  let end = 0;
  for (const match of children.matchAll(pattern)) {
    const index = match.index ?? 0;
    const text = match[0];
    const normalized = text.toLowerCase().replace(/s$/, '');
    const key = terms.find((term) => term.toLowerCase() === normalized);
    if (!key) continue;
    if (index > end) out.push(children.slice(end, index));
    out.push(
      <GlossaryTerm key={`${index}-${key}`} term={key}>
        {text}
      </GlossaryTerm>,
    );
    end = index + text.length;
  }
  if (end === 0) return children;
  if (end < children.length) out.push(children.slice(end));
  return <>{out}</>;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function GlossaryPage() {
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-5">
      <header>
        <h1 className="text-xl font-semibold">VibeMachine glossary</h1>
        <p className="mt-1 text-sm text-tx2">Plain-language explanations of terms used across the workspace.</p>
      </header>
      <dl className="flex flex-col divide-y divide-bd rounded-lg border border-bd bg-s1 px-4">
        {(Object.keys(glossary) as GlossaryKey[]).map((term) => (
          <div id={term.replaceAll(' ', '-')} key={term} className="py-3">
            <dt className="font-medium">{glossary[term].label}</dt>
            <dd className="mt-1 text-sm text-tx2">{glossary[term].description}</dd>
          </div>
        ))}
      </dl>
    </main>
  );
}
