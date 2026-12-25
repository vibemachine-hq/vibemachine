// AutomationSection (VM-1815): the section's add/edit dialog is mounted also while the empty state replaces the rows,
// so "+ Runbook" / "Add schedule" open it in a project without runbooks or schedules.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AutomationRow, AutomationSection } from './AutomationRow.js';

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

describe('AutomationRow extra line', () => {
  it('keeps an action error below the row grid', () => {
    const html = renderToString(
      <AutomationRow
        label="Runbook Firmware check"
        icon={<span />}
        name="Firmware check"
        summary="Check firmware"
        trigger="on demand only"
        last="never"
        actions={<button type="button">Run</button>}
        menuLabel="Firmware check: edit, schedule, delete"
        menu={[]}
        extra={<span className="text-red">No node can take the run: pi5-master: unreachable</span>}
      />,
    );

    const gridEnd = html.indexOf('</div>');
    const errorStart = html.indexOf('No node can take the run');
    expect(gridEnd).toBeGreaterThan(-1);
    expect(errorStart).toBeGreaterThan(gridEnd);
    expect(html).toContain('min-w-0 pl-7 text-[12px] break-words');
  });
});

describe('a row that is off (VM-2791)', () => {
  it('dims its text, not the row: the menu, the switch, an error line and its dialogs (VM-2912) keep their full colour', () => {
    const html = renderToString(
      <AutomationRow
        label="Rule nightly"
        icon={<span />}
        name="nightly"
        trigger="after a run ended"
        last="not triggered"
        actions={<button type="button">Run</button>}
        menuLabel="nightly: edit, delete"
        menu={[]}
        extra="It failed"
        off
      >
        <div role="dialog">Delete nightly?</div>
      </AutomationRow>,
    );
    const dimmed = [...html.matchAll(/<(\w+)[^>]*opacity-70[^>]*>/g)].map(
      (m) => html.slice(m.index).split('</span>')[0]!,
    );
    expect(dimmed).toHaveLength(4);
    for (const part of dimmed) expect(part).not.toMatch(/<button|It failed|<li|role="dialog"/);
    expect(html).toContain('Delete nightly?');
  });
});
