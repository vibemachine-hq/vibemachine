// The task form says which run mode takes the chosen type (VM-1618, of VM-1596).
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TaskRouteNote } from './TaskForm.js';

const modes = {
  research: { enabled: true, task_types: ['research'], write_paths: ['docs/proposals/**', 'docs/research/**'] },
  design: { enabled: true, task_types: ['design'], write_paths: ['docs/design/**'] },
};

describe('TaskRouteNote (VM-1618)', () => {
  it('names the mode for the type; a research task asking for code gets the hint, a dev task never', () => {
    const research = renderToString(<TaskRouteNote type="research" text="Audit and remove leftovers" modes={modes} />);
    expect(research).toContain('research → dev run (research rules): writes only docs/proposals/**, docs/research/**');
    expect(research).toContain('research work only files them as dev tasks');
    const question = renderToString(<TaskRouteNote type="research" text="Compare two caches" modes={modes} />);
    expect(question).not.toContain('role="note"');
    const chore = renderToString(<TaskRouteNote type="chore" text="remove the old flow" modes={modes} />);
    expect(chore).toContain('chore → dev run');
    expect(chore).not.toContain('role="note"');
    // Until the config is known: nothing.
    expect(renderToString(<TaskRouteNote type="research" text="x" modes={undefined} />)).toBe('');
  });
});
