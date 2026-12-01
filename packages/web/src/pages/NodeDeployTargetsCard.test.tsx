// Node page Deploy targets card (VM-257): read-only names and refused entries from the node's hello; not connected and
// none get a note.
import type { Node } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NodeDeployTargetsCard } from './NodeDeployTargetsCard.js';

const node = (deploy_targets: Node['deploy_targets']) => ({ id: 'N1', name: 'pi', deploy_targets }) as unknown as Node;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');

describe('NodeDeployTargetsCard (VM-257)', () => {
  it('lists the targets and the refused entries with their reasons', () => {
    const html = renderToString(
      <NodeDeployTargetsCard
        node={node({
          names: ['dev', 'staging'],
          refused: [
            { name: 'prod', reason: 'compose_project vibem-prod is the instance this node runs in' },
            { name: '*', reason: 'invalid JSON: Unexpected token' },
          ],
        })}
      />,
    );
    const t = text(html);
    expect(t).toContain('Deploy targets read-only');
    expect(t).toMatch(/dev .*staging/);
    expect(t).toContain('prod refused: compose_project vibem-prod is the instance this node runs in');
    expect(t).toContain('file refused: invalid JSON');
    expect(html).not.toMatch(/<button|<input/);
  });

  it('none, and not connected', () => {
    expect(text(renderToString(<NodeDeployTargetsCard node={node({ names: [], refused: [] })} />))).toContain(
      'None. The owner declares them on this node in deploy-targets.json',
    );
    expect(text(renderToString(<NodeDeployTargetsCard node={node(null)} />))).toContain('Not connected');
    expect(text(renderToString(<NodeDeployTargetsCard node={node(undefined)} />))).toContain('Not connected');
  });
});
