// VM-2812: one field chooses projects everywhere; an empty choice is never stored as "all projects" by accident.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from './projects.js';
import { allowedIds, choiceOf, noneChosen, projectMatches, ProjectsField } from './ProjectsField.js';

const projects = [
  { id: '01PROJECTSHOP0000000000000A', name: 'Shop', slug: 'shop' },
  { id: '01PROJECTBLOG0000000000000B', name: 'Квартирна черга', slug: 'flat-queue' },
];
const [shop, flat] = projects as [(typeof projects)[0], (typeof projects)[0]];

const render = (props: Partial<Parameters<typeof ProjectsField>[0]>) => {
  const c = new QueryClient();
  c.setQueryData(PROJECTS_KEY, projects);
  return renderToString(
    <QueryClientProvider client={c}>
      <ProjectsField choice={choiceOf([])} onChange={() => undefined} {...props} />
    </QueryClientProvider>,
  );
};

describe('ProjectsField (VM-2812)', () => {
  it('an empty stored list is all projects; Selected with nothing chosen is told apart from it', () => {
    expect(choiceOf([])).toEqual({ all: true, selected: [] });
    expect(choiceOf([shop.id])).toEqual({ all: false, selected: [shop.id] });
    expect(noneChosen(choiceOf([]))).toBe(false);
    expect(noneChosen({ all: false, selected: [] })).toBe(true);
    // The tags kept behind All projects are not stored.
    expect(allowedIds({ all: true, selected: [shop.id] })).toEqual([]);
    expect(allowedIds({ all: false, selected: [shop.id] })).toEqual([shop.id]);
  });

  it('the search finds by name or slug and leaves out the chosen ones', () => {
    expect(projectMatches(projects, [], '')).toEqual(projects);
    expect(projectMatches(projects, [], ' КВАРТ ')).toEqual([flat]);
    expect(projectMatches(projects, [], 'flat')).toEqual([flat]);
    expect(projectMatches(projects, [shop.id], '')).toEqual([flat]);
  });

  it('all projects shows no search field; selected shows names as tags, also for a deleted project', () => {
    const all = render({});
    expect(all).toContain('All projects');
    expect(all).not.toContain('role="combobox"');
    const some = render({ choice: choiceOf([flat.id, '01PROJECTGONE0000000GONE42']) });
    expect(some).toContain('aria-label="Remove Квартирна черга"');
    expect(some).toContain('aria-label="Remove GONE42"');
    expect(some).toContain('role="combobox"');
    expect(some).not.toContain('flat-queue');
    expect(some).not.toContain('No project chosen');
  });

  it('nothing chosen starts with the same words and says what it means there', () => {
    const choice = { all: false, selected: [] };
    expect(render({ choice })).toContain('No project chosen: add one, or pick All projects.');
    expect(render({ choice, none: 'no run gets it.' })).toContain('No project chosen: no run gets it.');
    // A secret has no "all projects".
    expect(render({ choice, withAll: false, none: 'by name only.' })).not.toContain('All projects');
  });
});
