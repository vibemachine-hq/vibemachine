// "Start anyway" (task VM-177): which refusals allow a forced start, and the overcommit it warns about.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import { forceableOf, overcommitWarning, overMb, StartAnyway } from './StartAnyway.js';

const SHORT = 'not enough allocatable resources (memory: 4096 MB requested by 2 active runs + 2048 MB > 6014 MB)';

describe('Start anyway (task VM-177)', () => {
  it('a forceable 409 names the node and the shortfall; other errors are not forceable', () => {
    const err = new ApiError(409, 'conflict', `no node can take the run: pi: ${SHORT}`, {
      reason: 'no_placement',
      forceable: true,
      force_node: 'pi',
      overcommit: SHORT,
    });
    expect(forceableOf(err)).toEqual({ node: 'pi', shortfall: SHORT });
    expect(forceableOf(new ApiError(409, 'conflict', 'no node can take the run: pi: too hot', {}))).toBeNull();
    // A per-run max refusal mentions no shortfall the owner could override.
    expect(
      forceableOf("the agent could not start: run limits above the node's per-run max (memory 4096 MB > 3072 MB)"),
    ).toBeNull();
    // The provisioning session's stored error text.
    expect(forceableOf(`the agent could not start: no node can take the run: master: ${SHORT}`)).toEqual({
      node: null,
      shortfall: SHORT,
    });
    expect(forceableOf(null)).toBeNull();
  });

  it('warns by how much memory the node is overcommitted', () => {
    expect(overMb(SHORT)).toBe(130);
    expect(
      overMb('not enough allocatable resources (cpus: 3 CPUs requested by 1 active run + 2 CPUs > 4 CPUs)'),
    ).toBeNull();
    const html = renderToStaticMarkup(
      <StartAnyway forceable={{ node: 'pi', shortfall: SHORT }} onForce={() => undefined} />,
    );
    expect(html).toContain('Starting anyway overcommits pi by 130 MB; runs may be OOM-killed.');
    expect(html).toContain('Start anyway');
    const unnamed = { node: null, shortfall: SHORT };
    expect(overcommitWarning(unnamed)).toContain('overcommits the node by');
    expect(overcommitWarning(unnamed, 'simple')).toContain('overcommits the machine by');
  });
});
