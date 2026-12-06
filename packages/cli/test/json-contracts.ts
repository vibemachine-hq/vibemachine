// `--json` output contracts of the main CLI commands (task VM-862, docs/COMPATIBILITY.md). Each command's JSON output
// is its route's response (lists: `{items, next_cursor}`); the versioned JSON Schema baselines live in
// `packages/cli/contracts/<command>.v<n>.json`. A breaking change needs a new version with a deprecation window.
import { InboxItem, routes } from '@vibem/shared';
import { z } from 'zod';

export interface JsonContract {
  /** Command words (`task ls`). */
  command: string;
  version: number;
  schema: z.ZodType;
}

const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), next_cursor: z.string().nullable() });

export const JSON_CONTRACTS: readonly JsonContract[] = [
  { command: 'task ls', version: 1, schema: page(routes.getTask.response) },
  {
    command: 'task show',
    version: 1,
    // The owner's answers on the task, when there are any (task VM-140).
    schema: routes.getTask.response.extend({ answers: z.array(InboxItem).optional() }),
  },
  { command: 'task add', version: 1, schema: routes.createTask.response },
  { command: 'task set', version: 1, schema: routes.updateTask.response },
  { command: 'run ls', version: 1, schema: page(routes.getRun.response) },
  { command: 'run show', version: 1, schema: routes.getRun.response },
  { command: 'inbox ls', version: 1, schema: page(routes.getInboxItem.response) },
  { command: 'inbox show', version: 1, schema: routes.getInboxItem.response },
  { command: 'memory search', version: 1, schema: page(routes.createMemory.response) },
  { command: 'memory add', version: 1, schema: routes.createMemory.response },
  { command: 'node ls', version: 1, schema: page(routes.getNode.response) },
  { command: 'node show', version: 1, schema: routes.getNode.response },
  { command: 'config get', version: 1, schema: routes.getProjectConfig.response },
];

/** File of a contract's baseline (`task-ls.v1.json`). */
export const contractFile = (c: Pick<JsonContract, 'command' | 'version'>) =>
  `${c.command.replace(/ /g, '-')}.v${c.version}.json`;

/** The JSON Schema of a contract's output, as committed. */
export function contractSchema(c: JsonContract): Record<string, unknown> {
  const out = z.toJSONSchema(c.schema, { io: 'output', unrepresentable: 'any' }) as Record<string, unknown>;
  delete out.$schema;
  return { $comment: `vibem ${c.command} --json, contract v${c.version} (docs/COMPATIBILITY.md)`, ...out };
}
