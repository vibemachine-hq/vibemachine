// Segmented (VM-249, DESIGN §4): as wide as its options, never stretched by its parent.
import { renderToString } from 'react-dom/server';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { nextPick, Segmented, Toggle } from './controls.js';

const groupClasses = (html: string): string[] => {
  const m = /<div role="radiogroup"[^>]*class="([^"]*)"/.exec(html);
  expect(m, 'radiogroup rendered').not.toBeNull();
  return m![1]!.split(' ');
};

describe('Segmented (VM-249)', () => {
  it('sizes to its options: a flex column or grid parent cannot stretch it, long labels wrap inside it', () => {
    const html = renderToString(
      <div className="flex flex-col">
        <Segmented label="Mode" value="dev" options={['dev', 'test'] as const} onChange={() => {}} />
      </div>,
    );
    const cls = groupClasses(html);
    // width: fit-content is not `auto`, so align-self / justify-self: stretch no longer applies.
    expect(cls).toEqual(expect.arrayContaining(['inline-flex', 'w-fit', 'max-w-full']));
    for (const stretch of ['w-full', 'flex-1', 'grow', 'self-stretch']) expect(cls).not.toContain(stretch);
  });

  it('renders one radio per option with the current one checked and the shown labels', () => {
    const html = renderToString(
      <Segmented
        label="Transport"
        value="http"
        options={['stdio', 'http'] as const}
        labels={{ http: 'HTTP' }}
        onChange={() => {}}
      />,
    );
    expect(html).toContain('aria-label="Transport"');
    expect(html.match(/role="radio"/g)).toHaveLength(2);
    expect(html).toMatch(/aria-checked="true"[^>]*>HTTP</);
    expect(html).toMatch(/aria-checked="false"[^>]*>stdio</);
  });

  it('keeps its options enabled while a pick is saved, so the focus stays in the group (VM-2531)', () => {
    const html = renderToString(
      <Segmented label="Policy" value="wait" options={['wait', 'ask'] as const} saving onChange={() => {}} />,
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toMatch(/ disabled=/);
  });

  it('sends the last pick made during a save when it ended, and never repeats a refused one (VM-2531)', () => {
    expect(nextPick('ask', 'fallback', 'fallback')).toBe('ask');
    expect(nextPick('wait', 'fallback', 'fallback')).toBe('wait');
    expect(nextPick('fallback', 'fallback', 'fallback')).toBeNull();
    expect(nextPick('fallback', 'fallback', 'wait')).toBeNull();
    expect(nextPick('wait', 'fallback', 'wait')).toBeNull();
    expect(nextPick('ask', null, 'wait')).toBe('ask');
    expect(nextPick(null, null, 'wait')).toBeNull();
  });
});

describe('Toggle (VM-2978)', () => {
  type Press = (e: { preventDefault: () => void }) => void;
  const press = (saving: boolean) => {
    const changes: boolean[] = [];
    let prevented = 0;
    const el = Toggle({ on: false, label: 'Live', saving, onChange: (v) => changes.push(v) }) as ReactElement<{
      onClick: Press;
    }>;
    el.props.onClick({ preventDefault: () => prevented++ });
    return { changes, prevented };
  };

  it('is never disabled while it saves, so it keeps the focus; it says busy and ignores a press', () => {
    const html = renderToString(<Toggle on label="Live" saving onChange={() => {}} />);
    expect(html).not.toMatch(/ disabled=/);
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('aria-busy="true"');
    expect(press(true)).toEqual({ changes: [], prevented: 1 });
  });

  it('otherwise changes on a press, and has no busy state', () => {
    const html = renderToString(<Toggle on label="Live" onChange={() => {}} />);
    expect(html).not.toMatch(/ aria-(disabled|busy)=/);
    expect(press(false)).toEqual({ changes: [true], prevented: 0 });
  });
});
