// Segmented (VM-249, DESIGN §4): as wide as its options, never stretched by its parent.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { nextPick, Segmented } from './controls.js';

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
