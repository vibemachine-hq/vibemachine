// Settings › Preview DNS and the text settings: a value that is not valid blocks Save (VM-2592).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { invalidEdits, type ConfigRow, type PendingEdit } from '../../ui/config.js';
import { stageValue } from './GeneralSettings.js';
import { PreviewDnsSettings } from './PreviewDnsSettings.js';

const rows = [{ path: 'preview.host', value: null, source: 'default', overridden: [] }] as unknown as ConfigRow[];

function editor() {
  const pending = new Map<string, PendingEdit>();
  const editing = {
    pending,
    edit: (path: string, e: PendingEdit) => void pending.set(path, e),
    undo: (path: string) => void pending.delete(path),
  } as unknown as ConfigEditing;
  return { pending, editing };
}

describe('invalid values (VM-2592)', () => {
  it('replace the valid part staged before them and count as invalid until fixed or undone', () => {
    const { pending, editing } = editor();
    stageValue(rows, editing, 'preview.host', 'preview.example.com');
    expect(invalidEdits(pending)).toEqual([]);
    stageValue(rows, editing, 'preview.host', 'preview.example.com_x', 'not a name');
    expect(pending.get('preview.host')).toMatchObject({ value: 'preview.example.com_x' });
    expect(invalidEdits(pending)).toEqual([['preview.host', 'not a name']]);
    stageValue(rows, editing, 'preview.host', 'preview.example.com');
    expect(invalidEdits(pending)).toEqual([]);
    stageValue(rows, editing, 'preview.host', null);
    expect(pending.size).toBe(0);
  });

  it('come back as typed, with the reason, when the page opens again', () => {
    const { editing } = editor();
    stageValue(rows, editing, 'preview.host', 'preview.example.com_x', 'not a name');
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <PreviewDnsSettings rows={rows} editing={editing} />
      </QueryClientProvider>,
    );
    expect(html).toContain('value="preview.example.com_x"');
    expect(html).toContain('Expected a lower-case DNS name');
  });
});
