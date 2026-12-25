import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText, readClipboard } from './clipboard.js';

afterEach(() => vi.unstubAllGlobals());

function fakeDocument(field?: { select: () => void }) {
  const created: { value: string; removed: boolean; focus: () => void; select: () => void }[] = [];
  const doc = {
    execCommand: vi.fn(() => true),
    getElementById: vi.fn(() => field ?? null),
    body: { appendChild: vi.fn() },
    createElement: vi.fn(() => {
      const el = {
        value: '',
        removed: false,
        style: {},
        setAttribute: vi.fn(),
        focus: vi.fn(),
        select: vi.fn(),
        remove() {
          el.removed = true;
        },
      };
      created.push(el);
      return el;
    }),
  };
  return { doc, created };
}

describe('copyText (task 339)', () => {
  it('uses the Clipboard API on secure origins', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    expect(await copyText('ssh-ed25519 AAA')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('ssh-ed25519 AAA');
  });

  it('falls back to selecting the given field and the copy command over plain HTTP', async () => {
    const field = { select: vi.fn() };
    const { doc } = fakeDocument(field);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', doc);
    expect(await copyText('ssh-ed25519 AAA', 'deploy-public-key')).toBe(true);
    expect(doc.getElementById).toHaveBeenCalledWith('deploy-public-key');
    expect(field.select).toHaveBeenCalled();
    expect(doc.execCommand).toHaveBeenCalledWith('copy');
  });

  it('without a field copies through a temporary textarea and removes it', async () => {
    const { doc, created } = fakeDocument();
    const before = { focus: vi.fn() };
    Object.assign(doc, { activeElement: before });
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', doc);
    expect(await copyText('abc')).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ value: 'abc', removed: true });
    // The focus is back where it was (VM-2609).
    expect(before.focus).toHaveBeenCalled();
  });
});

describe('readClipboard (VM-2999)', () => {
  const read = (readText: () => Promise<string>) => {
    vi.stubGlobal('navigator', { clipboard: { readText } });
    return readClipboard();
  };

  it('gives the text, or says why there is none', async () => {
    expect(await read(() => Promise.resolve('ls\n'))).toEqual({ text: 'ls\n' });
    expect(await read(() => Promise.resolve(''))).toEqual({ why: 'The clipboard holds no text.' });
    expect(await read(() => Promise.reject(new Error('NotAllowedError')))).toEqual({
      why: 'The browser did not let this page read the clipboard.',
    });
  });

  it('names HTTPS on an origin without the Clipboard API', async () => {
    vi.stubGlobal('navigator', {});
    expect(await readClipboard()).toEqual({ why: 'The browser lets a page read the clipboard only over HTTPS.' });
  });
});
