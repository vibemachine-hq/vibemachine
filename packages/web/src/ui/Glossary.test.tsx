import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { GlossaryPage, GlossaryTerm, GlossaryText } from './Glossary.js';

const render = (node: React.ReactNode) => renderToString(<MemoryRouter>{node}</MemoryRouter>);

describe('glossary hints (VM-1753)', () => {
  it('renders an accessible, dotted-underlined term control', () => {
    const html = render(<GlossaryTerm term="lane" />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('decoration-dotted');
    expect(html).toContain('>lane</button>');
  });

  it('annotates glossary terms in ordinary copy and lists the shared definitions', () => {
    const text = render(<GlossaryText>Work cycle mode chooses how runs happen on nodes and accounts.</GlossaryText>);
    expect(text).toContain('Work cycle mode');
    expect(text.match(/aria-expanded="false"/g)).toHaveLength(3);
    const page = render(<GlossaryPage />);
    expect(page).toContain('id="pre-merge-gate"');
    expect(page).toContain('checks a change before it is merged');
  });
});
