// The question group head (VM-2160): the project is a link of its own beside the open/close button, never inside it.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { QuestionGroup } from './QuestionGroup.js';

const render = (extra: { slug?: string; internal?: boolean; projectExists?: boolean }) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <QuestionGroup group="secrets-plan" project="P1" projectName="Shop" items={[]} {...extra}>
          <p>card</p>
        </QuestionGroup>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('QuestionGroup head (VM-2160)', () => {
  it('links the project outside the toggle button', () => {
    const html = render({ slug: 'shop' });
    expect(html).toMatch(/<button [^>]*aria-expanded="true"[^>]*>(?:(?!<\/button>).)*0 questions · secrets-plan/);
    const button = /<button[^>]*>(.*?)<\/button>/.exec(html)![1]!;
    expect(button).not.toContain('<a ');
    expect(html).toMatch(/<a [^>]*data-entity="project" href="\/projects\/shop"[^>]*>Shop<\/a>/);
  });

  it('a deleted project or one without a slug is plain text', () => {
    expect(render({ slug: 'shop', projectExists: false })).not.toContain('href="/projects/shop"');
    expect(render({})).not.toContain('data-entity=');
  });
});
