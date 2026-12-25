// The Paste key of the phone's terminal without a readable clipboard (VM-2999): the dialog with a field to paste into.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PasteDialog } from './TerminalPane.js';

const html = (connected: boolean) =>
  renderToString(
    <PasteDialog why="The clipboard holds no text." connected={connected} onPaste={() => {}} onClose={() => {}} />,
  );

describe('PasteDialog', () => {
  it('says why the clipboard was not read and has a field for the text', () => {
    expect(html(true)).toContain('The clipboard holds no text.');
    expect(html(true)).toMatch(/<textarea[^>]*aria-label="Text to paste"/);
    expect(html(true)).not.toContain('not connected');
  });

  it('says when the terminal is away, where the text would be lost', () => {
    expect(html(false)).toContain('The terminal is not connected.');
  });
});
