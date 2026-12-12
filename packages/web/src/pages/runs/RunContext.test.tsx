// The context meter of a work run (VM-1681): ticks at the mode's warning and critical threshold.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContextLimitMeter } from './RunContext.js';

describe('ContextLimitMeter (VM-1681)', () => {
  it('ticks at warn and critical of the window; below the warning teal', () => {
    const html = renderToString(
      <ContextLimitMeter used={100_000} window={1_000_000} warn={300_000} critical={600_000} warned={false} />,
    );
    expect(html).toMatch(/style="left:30%"[^>]*data-tick="warn"/);
    expect(html).toMatch(/style="left:60%"[^>]*data-tick="critical"/);
    expect(html).toContain('width:10%;background:var(--teal)');
    expect(html).toContain('context 100k / 1000k');
    expect(html).toContain('warn 300k · critical 600k');
    expect(html).not.toContain('past');
  });

  it('past the warning yellow with what happens; past critical red; no critical tick when there is none', () => {
    const warned = renderToString(
      <ContextLimitMeter used={170_000} window={200_000} warn={160_000} critical={190_000} warned />,
    );
    expect(warned).toContain('background:var(--yellow)');
    expect(warned).toContain('past the warning: hands over and ends');
    const critical = renderToString(
      <ContextLimitMeter used={195_000} window={200_000} warn={160_000} critical={190_000} warned />,
    );
    expect(critical).toContain('background:var(--red)');
    expect(critical).toContain('past critical: soft stop');
    const none = renderToString(
      <ContextLimitMeter used={10_000} window={null} warn={300_000} critical={null} warned={false} />,
    );
    expect(none).not.toContain('data-tick="critical"');
    expect(none).toContain('style="left:100%"');
    expect(none).toContain('context 10k<');
  });
});
