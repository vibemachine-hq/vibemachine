// AutomationSection (VM-1815): the section's add/edit dialog is mounted also while the empty state replaces the rows,
// so "+ Runbook" / "Add schedule" open it in a project without runbooks or schedules.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AutomationSection } from './AutomationRow.js';

const dialog = <div role="dialog">New runbook</div>;

describe('AutomationSection dialog (VM-1815)', () => {
  it('renders the dialog with the empty state, without rows', () => {
    const html = renderToString(
      <AutomationSection id="Runbooks" title="Runbooks" count={0} empty={<span>No runbooks yet.</span>} dialog={dialog}>
        <p>rows</p>
      </AutomationSection>,
    );
    expect(html).toContain('No runbooks yet.');
    expect(html).not.toContain('rows');
    expect(html).toContain('role="dialog"');
  });

  it('renders the dialog next to the rows', () => {
    const html = renderToString(
      <AutomationSection id="Runbooks" title="Runbooks" count={1} dialog={dialog}>
        <p>rows</p>
      </AutomationSection>,
    );
    expect(html).toContain('rows');
    expect(html).toContain('role="dialog"');
  });
});
