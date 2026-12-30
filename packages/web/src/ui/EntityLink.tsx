/**
 * Entity values as links (VM-2156): every value that names something with its own page — a node, an account, a
 * project, a task, a run, … — renders through `EntityLink`, a real router link (middle-click and "open in new tab"
 * work) to that page. A value whose entity is gone or unknown (`exists={false}`, or a reference without a page) is
 * plain text, never a broken link. Inside a clickable row (`rowProps`, task 534) the link keeps its own click: the row
 * forwards only clicks on its empty space. `entityHref` is the one map from a reference to its page.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router';

export type EntityRef =
  | { kind: 'node'; id: string }
  | { kind: 'account'; id: string }
  | {
      kind: 'project';
      slug: string;
      /** The Controller's own (internal) project: it lives on /controller. */ internal?: boolean | undefined;
    }
  | { kind: 'task'; project: string; key: string }
  | { kind: 'run'; project: string; id: string; mode?: string | undefined }
  | { kind: 'chat'; project: string; id: string }
  | { kind: 'milestone'; project: string; id: string }
  | { kind: 'build'; project: string; id: string }
  | { kind: 'repo'; project: string }
  | { kind: 'pipeline'; project?: string | null | undefined; name: string; run?: string | undefined }
  | { kind: 'job'; id: string }
  | { kind: 'inbox'; id: string }
  | { kind: 'integration'; tab: string }
  | { kind: 'secret'; project?: string | null | undefined }
  | { kind: 'skill' }
  | { kind: 'template' };

export type EntityKind = EntityRef['kind'];

const enc = encodeURIComponent;

/** The page of an entity reference (`/nodes/<id>`, `/projects/<slug>/runs/<id>`, …). */
export function entityHref(ref: EntityRef): string {
  switch (ref.kind) {
    case 'node':
      return `/nodes/${enc(ref.id)}`;
    case 'account':
      return `/integrations/ai?account=${enc(ref.id)}`;
    case 'project':
      return ref.internal ? '/controller' : `/projects/${enc(ref.slug)}`;
    case 'task':
      return `/projects/${enc(ref.project)}/board?task=${enc(ref.key)}`;
    case 'run':
      // Controller sessions open where they are talked to (as the activity links, task 435).
      if (ref.mode === 'controller') return `/projects/${enc(ref.project)}/controller`;
      if (ref.mode === 'chat') return `/projects/${enc(ref.project)}/chats/${enc(ref.id)}`;
      return `/projects/${enc(ref.project)}/runs/${enc(ref.id)}`;
    case 'chat':
      return `/projects/${enc(ref.project)}/chats/${enc(ref.id)}`;
    case 'milestone':
      return `/projects/${enc(ref.project)}/board?view=milestones&m=${enc(ref.id)}`;
    case 'build':
      return `/projects/${enc(ref.project)}/builds?build=${enc(ref.id)}`;
    case 'repo':
      return `/projects/${enc(ref.project)}/settings?section=repos`;
    case 'pipeline': {
      const base = ref.project ? `/projects/${enc(ref.project)}/automation/pipelines` : '/pipelines';
      const page = `${base}/${enc(ref.name)}`;
      return ref.run ? `${page}/runs/${enc(ref.run)}` : page;
    }
    case 'job':
      return `/activity/jobs?job=${enc(ref.id)}`;
    case 'inbox':
      return `/inbox?item=${enc(ref.id)}`;
    case 'integration':
      return `/integrations/${enc(ref.tab)}`;
    case 'secret':
      return ref.project ? `/projects/${enc(ref.project)}/settings?section=secrets` : '/settings/secrets';
    case 'skill':
      return '/settings/skills';
    case 'template':
      return '/settings/templates';
  }
}

/**
 * The entity an actor string names (VM-2161): `run:<id>` → that run (needs its project's slug; a run of the internal
 * project is the Controller's), `node:<id>` → that node; null for `owner`, `system`, controllers and the rest.
 */
export function actorEntity(
  actor: string,
  project?: { slug: string; internal?: boolean | undefined } | null,
  mode?: string | undefined,
): EntityRef | null {
  const at = actor.indexOf(':');
  const [kind, id] = [actor.slice(0, at), actor.slice(at + 1)];
  if (at < 0 || !id) return null;
  if (kind === 'node') return { kind: 'node', id };
  if (kind !== 'run' || !project) return null;
  if (project.internal) return { kind: 'project', slug: project.slug, internal: true };
  return { kind: 'run', project: project.slug, id, mode };
}

/** Looks like a link without shouting in dense tables: a quiet underline that firms up on hover and focus. */
export const ENTITY_LINK =
  'underline decoration-tx3/50 decoration-dotted underline-offset-2 hover:text-tx hover:decoration-solid hover:decoration-current focus-visible:decoration-solid';

/**
 * A 44 px hit area on phones (VM-2160) for an inline link in running text, which the e2e touch-target check counts:
 * an invisible `::after` 14 px above and below and 8 px to the sides. Do not combine it with `truncate` (its overflow
 * clips the `::after`); let the value wrap instead.
 */
export const ENTITY_HIT =
  "max-md:relative max-md:after:absolute max-md:after:-inset-x-2 max-md:after:-inset-y-[14px] max-md:after:content-['']";

/**
 * One cut-off line (VM-2163) that keeps an `ENTITY_HIT` inside it on phones: `truncate` clips with `overflow: hidden`,
 * which also cuts a link's 44 px `::after`; `overflow: clip` with a 22 px clip margin on phones lets it reach out on every
 * side while the text still ends in an ellipsis at the box edge. Safari has no `overflow-clip-margin`: there it is clipped
 * sideways only, which keeps the height (VM-2708); `vm-cut` gives the line side room there (styles.css, VM-3005).
 */
export const ENTITY_TRUNCATE =
  'vm-cut min-w-0 overflow-x-clip text-ellipsis whitespace-nowrap max-md:supports-[overflow-clip-margin:22px]:overflow-clip max-md:supports-[overflow-clip-margin:22px]:[overflow-clip-margin:22px]';

/** For a value already drawn as a pill or tag: no underline at rest, one on hover and focus. */
export const ENTITY_LINK_QUIET = 'hover:underline focus-visible:underline';

export function EntityLink({
  to,
  exists = true,
  children,
  className,
  title,
  quiet = false,
}: {
  /** The entity; null (no reference) renders plain text. */
  to: EntityRef | null | undefined;
  /** False when the entity is deleted or unknown: plain text, not a broken link. */
  exists?: boolean;
  children: ReactNode;
  className?: string;
  title?: string | undefined;
  /** A pill or tag inside (VM-2158): underline only on hover/focus. */
  quiet?: boolean;
}) {
  if (!to || !exists) {
    return (
      <span className={className} title={title} data-entity-missing={to ? to.kind : undefined}>
        {children}
      </span>
    );
  }
  return (
    <Link
      to={entityHref(to)}
      className={[quiet ? ENTITY_LINK_QUIET : ENTITY_LINK, className].filter(Boolean).join(' ')}
      title={title}
      data-entity={to.kind}
    >
      {children}
    </Link>
  );
}
