import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { SourceTag } from './SourceTag.js';

const html = (el: React.ReactElement) => renderToString(<StaticRouter location="/">{el}</StaticRouter>);
const names = (id: string) => (id === 'P1' ? 'shop' : undefined);

describe('SourceTag (VM-2158)', () => {
  it('links a project source to its project; other sources and unknown projects stay plain', () => {
    const project = html(<SourceTag source="project:P1" projectName={names} />);
    expect(project).toContain('href="/projects/shop"');
    expect(project).toContain('project:shop');
    expect(html(<SourceTag source="owner" projectName={names} />)).not.toContain('<a');
    const gone = html(<SourceTag source="project:P9AAAAAAAA" projectName={names} tag={false} />);
    expect(gone).not.toContain('<a');
    expect(gone).toContain('project:P9AAAAAA');
  });
});
