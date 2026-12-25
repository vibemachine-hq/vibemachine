import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { GlossaryPage, GlossaryTerm, GlossaryText, hintPosition, hintRegistry } from './Glossary.js';

const render = (node: React.ReactNode) => renderToString(<MemoryRouter>{node}</MemoryRouter>);

describe('glossary hints (VM-1753)', () => {
  it('renders an accessible, dotted-underlined term control', () => {
    const html = render(<GlossaryTerm term="lane" />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('decoration-dotted');
    expect(html).toContain('>lane</button>');
  });

  it('the page lists the terms by the alphabet, each with a capital (VM-2772)', () => {
    const terms = [...render(<GlossaryPage />).matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1]!);
    expect(terms.length).toBeGreaterThan(5);
    expect(terms).toEqual([...terms].sort((a, b) => a.localeCompare(b, 'en')));
    expect(terms.filter((t) => !/^[A-Z]/.test(t))).toEqual([]);
  });

  it('annotates glossary terms in ordinary copy and lists the shared definitions', () => {
    const text = render(<GlossaryText>Work cycle mode chooses how runs happen on nodes and accounts.</GlossaryText>);
    expect(text).toContain('Work cycle mode');
    expect(text.match(/aria-expanded="false"/g)).toHaveLength(3);
    const page = render(<GlossaryPage />);
    expect(page).toContain('id="pre-merge-gate"');
    expect(page).toContain('checks a change before it is merged');
  });

  it('one hint open at a time: opening one closes the one before (VM-1982)', () => {
    const reg = hintRegistry();
    const closed: string[] = [];
    const a = () => closed.push('a');
    const b = () => closed.push('b');
    reg.claim(a);
    reg.claim(a);
    expect(closed).toEqual([]);
    reg.claim(b);
    expect(closed).toEqual(['a']);
    // A hint that closed by itself is not closed again.
    reg.release(b);
    reg.claim(a);
    expect(closed).toEqual(['a']);
    // Releasing another hint does not forget the open one.
    reg.release(b);
    reg.claim(b);
    expect(closed).toEqual(['a', 'a']);
  });

  // VM-1878: the hint opened above a term at the top of the scroll area (and inside a truncated heading) was clipped,
  // so its link could not be clicked. Fixed hint in a portal, placed where it fits.
  describe('hint position', () => {
    const hint = { width: 256, height: 70 };
    const phone = { width: 390, height: 844 };
    const term = (top: number, left: number) => ({ top, bottom: top + 18, left, right: left + 40 });

    it('opens above the term when there is room', () => {
      expect(hintPosition(term(400, 60), hint, phone)).toEqual({ top: 400 - 8 - 70, left: 60, below: false });
    });

    it('flips below a term near the top of the viewport', () => {
      expect(hintPosition(term(6, 60), hint, phone)).toEqual({ top: 24 + 8, left: 60, below: true });
    });

    it('stays inside the viewport at the right and left edges', () => {
      expect(hintPosition(term(400, 360), hint, phone).left).toBe(390 - 8 - 256);
      expect(hintPosition(term(400, -20), hint, phone).left).toBe(8);
    });
  });
});
