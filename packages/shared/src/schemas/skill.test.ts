// A rename rewrites only the `name:` line of SKILL.md (VM-104), also with `$$` or `` $` `` in the description (VM-2325).
import { expect, it } from 'vitest';
import { parseSkillFrontmatter, withSkillName } from './skill.js';

const file = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\nThe body.\n`;

it.each([
  ['control: no pattern', 'Checks the prices of the shop'],
  ['$$', 'Checks the shell variable $$ of a script'],
  ['`$`', 'Checks that prices start with `$` and not with a letter'],
])('a renamed skill keeps its description (%s)', (_name, description) => {
  const renamed = withSkillName(file('price-check', description), 'prices');
  expect(renamed).toBe(file('prices', description));
  expect(parseSkillFrontmatter(renamed)).toEqual({ name: 'prices', description });
});
