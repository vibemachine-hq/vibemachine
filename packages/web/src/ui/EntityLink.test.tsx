import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { EntityLink, actorEntity, entityHref, type EntityRef } from './EntityLink.js';
import baseline from './entity-links-baseline.json' with { type: 'json' };

const html = (el: React.ReactElement) => renderToString(<StaticRouter location="/">{el}</StaticRouter>);

describe('EntityLink (VM-2156)', () => {
  it('maps every kind to its page', () => {
    const cases: [EntityRef, string][] = [
      [{ kind: 'node', id: 'N1' }, '/nodes/N1'],
      [{ kind: 'account', id: 'A1' }, '/integrations/ai?account=A1'],
      [{ kind: 'project', slug: 'shop' }, '/projects/shop'],
      [{ kind: 'task', project: 'shop', key: 'SHO-1' }, '/projects/shop/board?task=SHO-1'],
      [{ kind: 'run', project: 'shop', id: 'R1' }, '/projects/shop/runs/R1'],
      [{ kind: 'run', project: 'shop', id: 'R1', mode: 'controller' }, '/projects/shop/controller'],
      [{ kind: 'run', project: 'shop', id: 'R1', mode: 'chat' }, '/projects/shop/chats/R1'],
      [{ kind: 'chat', project: 'shop', id: 'C1' }, '/projects/shop/chats/C1'],
      [{ kind: 'milestone', project: 'shop', id: 'M1' }, '/projects/shop/board?view=milestones&m=M1'],
      [{ kind: 'repo', project: 'shop' }, '/projects/shop/settings?section=repos'],
      [{ kind: 'pipeline', name: 'deploy' }, '/pipelines/deploy'],
      [
        { kind: 'pipeline', project: 'shop', name: 'deploy', run: 'P1' },
        '/projects/shop/automation/pipelines/deploy/runs/P1',
      ],
      [{ kind: 'job', id: 'J1' }, '/activity/jobs?job=J1'],
      [{ kind: 'inbox', id: 'I1' }, '/inbox?item=I1'],
      [{ kind: 'integration', tab: 'git' }, '/integrations/git'],
      [{ kind: 'secret' }, '/settings/secrets'],
      [{ kind: 'secret', project: 'shop' }, '/projects/shop/settings?section=secrets'],
      [{ kind: 'skill' }, '/settings/skills'],
      [{ kind: 'template' }, '/settings/templates'],
      [{ kind: 'project', slug: 'a b/c' }, '/projects/a%20b%2Fc'],
      [{ kind: 'project', slug: 'global-controller', internal: true }, '/controller'],
    ];
    for (const [ref, href] of cases) expect(entityHref(ref), ref.kind).toBe(href);
  });

  it('an actor names its run or node (VM-2161)', () => {
    expect(actorEntity('run:R1', { slug: 'shop' })).toEqual({
      kind: 'run',
      project: 'shop',
      id: 'R1',
      mode: undefined,
    });
    expect(actorEntity('run:R1', { slug: 'gc', internal: true })).toEqual({
      kind: 'project',
      slug: 'gc',
      internal: true,
    });
    expect(actorEntity('run:R1')).toBeNull();
    expect(actorEntity('node:N1')).toEqual({ kind: 'node', id: 'N1' });
    for (const a of ['owner', 'system', 'controller:shop', 'run:'])
      expect(actorEntity(a, { slug: 'shop' }), a).toBeNull();
  });

  it('is a real link; a deleted or missing entity is plain text', () => {
    const link = html(<EntityLink to={{ kind: 'node', id: 'N1' }}>pi5</EntityLink>);
    expect(link).toMatch(/^<a [^>]*>pi5<\/a>$/);
    expect(link).toContain('href="/nodes/N1"');
    expect(link).toContain('data-entity="node"');
    const gone = html(
      <EntityLink to={{ kind: 'node', id: 'N1' }} exists={false}>
        n1
      </EntityLink>,
    );
    expect(gone).not.toContain('<a');
    expect(gone).toContain('data-entity-missing="node"');
    expect(html(<EntityLink to={null}>–</EntityLink>)).toBe('<span>–</span>');
  });
});

/**
 * The guard (VM-2156): a JSX child that renders an entity's name (`names.node(…)`, `c.node_name`, `project.name`, …)
 * outside an `EntityLink` is a bare value. Counts per file may only go down: a new screen fails here until it links
 * its values (or the case is added to the baseline with a reason in review); a file that got better lowers its count.
 */
const ENTITY =
  /\b(names\.(node|account)\(|node_name|nodeName|account_name|accountName|project_name|projectName|pipeline_name|pipelineName|rerun_of)\b|\brun_id\.slice\(|\.(node|account|project)\??\.name\b|\bactorLabel\(|\.(actor|created_by)\b/;

export function bareEntityCount(source: string): number {
  let n = 0;
  const re = /\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    if (!ENTITY.test(m[1]!) || /^\s*\/\*/.test(m[1]!)) continue;
    // Walk back over the whitespace before the brace (no prefix copies: the scan stays linear, VM-2161).
    let at = m.index - 1;
    let newline = false;
    while (at >= 0 && /\s/.test(source[at]!)) newline ||= source[at--] === '\n';
    const prev = source[at];
    // A JSX child: right after a tag's `>`, or on its own line after another child.
    if (prev !== '>' && !((prev === '}' || prev === ')') && newline)) continue;
    // An arrow function's body (`=> {`) is code, not a JSX child (VM-2163).
    if (prev === '>' && source[at - 1] === '=') continue;
    const tag = source.slice(source.lastIndexOf('<', at), at + 1);
    if (/^<(option|EntityLink)\b/.test(tag)) continue;
    n++;
  }
  return n;
}

describe('bare entity values (VM-2156 guard)', () => {
  it('finds a bare name and skips linked ones, options and attributes', () => {
    expect(bareEntityCount('<td>{names.node(run.node_id)}</td>')).toBe(1);
    expect(bareEntityCount('<td>\n  {c.node_name}\n</td>')).toBe(1);
    expect(bareEntityCount('<EntityLink to={x}>{names.node(run.node_id)}</EntityLink>')).toBe(0);
    expect(bareEntityCount('<option value={p.id}>{p.project?.name}</option>')).toBe(0);
    expect(bareEntityCount('<td title={c.node_name}>x</td>')).toBe(0);
    expect(bareEntityCount('rows={() => [1].map((g) => {\n  return [g.account?.name];\n})}')).toBe(0);
    expect(bareEntityCount('<span className="font-mono">{run.pipeline_name}</span>')).toBe(1);
    expect(bareEntityCount('<Link to={x}>\n  {run.rerun_of.slice(-8)}\n</Link>')).toBe(1);
    // A run id shown as text (VM-2160).
    expect(bareEntityCount('<span>\n  {item.run_id.slice(0, 10)}\n</span>')).toBe(1);
  });

  it('no file renders more bare entity values than its baseline', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.tsx') && !p.includes('.test.')) files.push(p);
      }
    };
    walk(root);
    const now: Record<string, number> = {};
    for (const f of files) {
      const n = bareEntityCount(readFileSync(f, 'utf8'));
      if (n) now[relative(root, f)] = n;
    }
    const allowed = baseline.files as Record<string, number>;
    const worse = Object.entries(now).filter(([f, n]) => n > (allowed[f] ?? 0));
    expect(worse, 'bare entity names: render them with <EntityLink> (ui/EntityLink.tsx)').toEqual([]);
    const better = Object.entries(allowed).filter(([f, n]) => (now[f] ?? 0) < n);
    expect(better, 'fewer bare entity names than the baseline: lower it in ui/entity-links-baseline.json').toEqual([]);
  });
});
