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
    expect(render({ bare: true })).not.toContain('aria-expanded');
  });
});
