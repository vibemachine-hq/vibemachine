/**
 * VM-2222: renaming a skill rewrites the head of its SKILL.md with `text.replace(oldHead, newHead)`: `$$`, `$&`, `` $` ``
 * and `$'` in the description are replacement patterns, so the description the agents get is changed or the head breaks.
 * Same mistake as the MCP check (pipe-mcp-check-dollar-secret). Expected: task VM-104, "renames rewrite the file the
 * agents get": only the `name:` line changes.
 */
import { expect, it } from 'vitest';
import { parseSkillFrontmatter, withSkillName } from '../../../../packages/shared/src/schemas/skill.js';

const file = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nThe body.\n`;

it.each([
  ['control: no pattern', 'Checks the prices of the shop'],
  ['$$', 'Checks the shell variable $$ of a script'],
  ['`$`', 'Checks that prices start with `$` and not with a letter'],
])('a renamed skill keeps its description (%s)', (_name, description) => {
  const renamed = withSkillName(file('price-check', description), 'prices');
  expect(renamed).toBe(file('prices', description));
  expect(parseSkillFrontmatter(renamed)).toEqual({ name: 'prices', description });
});
