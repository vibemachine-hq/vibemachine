/**
 * The line under the Integrations tabs (VM-2784): what the tab is for and its one add button, at the same place on
 * every tab, always primary and named after what it adds. Everything else a tab offers goes into the ⋮ menu beside it.
 */
import { Plus } from 'lucide-react';
import { RowMenu, type RowMenuItem } from '../automations/AutomationRow.js';
import { Button } from '../controls.js';

export function AddHeader({
  text,
  label,
  onAdd,
  menu,
}: {
  text: string;
  label: string;
  onAdd: () => void;
  menu?: readonly RowMenuItem[];
}) {
  return (
    // On a phone the button goes under the text, so neither is squeezed into a narrow column.
    <div className="flex min-w-0 items-start justify-between gap-3 max-md:flex-col max-md:items-stretch">
      <p className="min-w-0 flex-1 text-[13px] text-tx2">{text}</p>
      <div className="flex shrink-0 items-center gap-1">
        <Button kind="primary" className="max-md:flex-1" onClick={onAdd}>
          <Plus size={14} aria-hidden="true" /> {label}
        </Button>
        {menu?.length ? <RowMenu items={menu} label="More actions" /> : null}
      </div>
    </div>
  );
}
