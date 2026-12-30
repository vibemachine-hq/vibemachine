import type { InboxItem } from '@vibem/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ProjectGroup } from './grouping.js';
import { ProjectGroupView } from './InboxGroups.js';

const group: ProjectGroup<InboxItem> = {
  key: 'p1',
  projectId: 'p1',
  project: null,
  tasks: [],
  needs: 1,
  fyi: 2,
  answered: 0,
  resolved: 0,
  expired: 0,
  recorded: 0,
  urgent: 0,
  blocking: 0,
  autoAt: null,
};

const render = (layout: { flat?: boolean; bare?: boolean }) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <ProjectGroupView group={group} name="Shop" open onToggle={() => {}} okAll={null} {...layout}>
        <p data-testid="card">card</p>
      </ProjectGroupView>
    </MemoryRouter>,
  );

describe('ProjectGroupView', () => {
  // VM-1651: crossing the phone breakpoint (a resize, a rotation, a full-page screenshot) flips `flat`; the cards must
  // stay at the same place in the tree or React remounts them and an open card loses its picked option and text.
  it('keeps the cards in the same body element in every layout', () => {
    for (const layout of [{}, { flat: true }, { bare: true }]) {
      const html = render(layout);
      expect(html, JSON.stringify(layout)).toMatch(
        /<div id="inbox-project-p1" class="[^"]*"><p data-testid="card">card<\/p><\/div><\/section>$/,
      );
    }
  });

  it('shows the head only on the full layout, the counts for screen readers on phones', () => {
    expect(render({})).toContain('aria-expanded="true"');
    expect(render({ flat: true })).not.toContain('aria-expanded');
    expect(render({ flat: true })).toContain('class="sr-only"');
    // Phones: the project once, as a sticky heading (VM-2760); its own inbox has the name in the page head.
    expect(render({ flat: true })).toMatch(/sticky[^>]*>.*<h2[^>]*>Shop<\/h2>/);
    expect(render({ flat: true, bare: true })).not.toContain('<h2');
    expect(render({ bare: true })).not.toContain('aria-expanded');
  });

  // VM-2072: Answered and Archive count what they show, never 'need you'.
  it('counts answered, resolved and expired items as such', () => {
    const closed = { ...group, needs: 0, fyi: 0, answered: 1, resolved: 2, expired: 3 };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ProjectGroupView group={closed} name="Shop" open onToggle={() => {}} okAll={null}>
          <p>card</p>
        </ProjectGroupView>
      </MemoryRouter>,
    );
    expect(html).not.toContain('need you');
    expect(html).not.toContain('FYI');
    for (const text of ['1</span> answered', '2</span> resolved', '3</span> expired']) expect(html).toContain(text);
  });
});
