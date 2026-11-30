/**
 * Slash commands in the message composer (task VM-80): one registry per chat view — the built-in commands (each calls
 * an existing API action of the view) and the session's own provider commands and skills (sent to the agent as text,
 * marked `agent`). Typing `/` at the start of a message opens the autocomplete; an unknown `/something` is sent to the
 * agent unchanged, so provider-side commands keep working.
 */

export type SlashSource = 'builtin' | 'agent';

export interface SlashCommand {
  /** Without the leading `/` (`help`, `vibem:inbox-triage`). */
  name: string;
  /** Argument hint (`<model>`, `[what to keep]`); none = picking it runs it at once. */
  args?: string | undefined;
  /** One line. */
  description: string;
  source: SlashSource;
  /** Why it cannot run here and now; it is still listed, dimmed, with this reason. */
  unavailable?: string | null | undefined;
}

export interface ParsedSlash {
  name: string;
  /** The rest after the name, trimmed (may span lines). */
  args: string;
}

const SLASH = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/;

/** `/name args…` at the very start of a message (after trimming); null for anything else. */
export function parseSlash(text: string): ParsedSlash | null {
  const m = SLASH.exec(text.trim());
  if (!m) return null;
  return { name: m[1]!, args: (m[2] ?? '').trim() };
}

/** The query of the autocomplete: the text is just `/` and a name being typed (no space yet), else null. */
export function slashQuery(text: string): string | null {
  const m = /^\/(\S*)$/.exec(text);
  return m ? m[1]! : null;
}

/**
 * Commands matching a query, case-insensitive: names starting with it first (built-ins before agent commands, then
 * the registry's order), then names containing it (`/inbox` finds `vibem:inbox-triage`).
 */
export function filterSlash(commands: readonly SlashCommand[], query: string): SlashCommand[] {
  const q = query.toLowerCase();
  const rank = (c: SlashCommand): number => {
    const n = c.name.toLowerCase();
    const base = c.source === 'builtin' ? 0 : 1;
    if (n.startsWith(q)) return base;
    // A namespaced skill (`plugin:name`) matches on its own part too.
    const local = n.includes(':') ? n.slice(n.indexOf(':') + 1) : null;
    if (local?.startsWith(q)) return 2 + base;
    if (n.includes(q)) return 4 + base;
    return -1;
  };
  return commands
    .map((c, i) => ({ c, i, r: rank(c) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.c);
}

/** The registry of a view: its built-ins and the session's commands not shadowed by a built-in, deduplicated. */
export function slashRegistry(builtins: readonly SlashCommand[], agent: readonly string[]): SlashCommand[] {
  const seen = new Set(builtins.map((c) => c.name));
  const out = [...builtins];
  for (const raw of agent) {
    const name = raw.replace(/^\//, '').trim();
    if (!name || seen.has(name) || !/^[\w:.-]+$/.test(name)) continue;
    seen.add(name);
    out.push({ name, description: 'Sent to the agent', source: 'agent' });
  }
  return out;
}

/** The built-in a message invokes, if any: a registered built-in name; anything else goes to the agent as text. */
export function builtinOf(
  commands: readonly SlashCommand[],
  text: string,
): { command: SlashCommand; args: string } | null {
  const p = parseSlash(text);
  if (!p) return null;
  const command = commands.find((c) => c.source === 'builtin' && c.name === p.name);
  return command ? { command, args: p.args } : null;
}

/** What picking a command in the autocomplete does: run it now (a built-in without arguments) or complete the text. */
export function pickAction(c: SlashCommand): { run: true } | { run: false; text: string } {
  return c.source === 'builtin' && !c.args ? { run: true } : { run: false, text: `/${c.name} ` };
}

/** `/help`: one line per command. */
export function helpLines(commands: readonly SlashCommand[]): string[] {
  return commands.map((c) => {
    const head = `/${c.name}${c.args ? ` ${c.args}` : ''}`;
    const tail = c.source === 'agent' ? 'agent command' : c.description;
    return `${head} — ${tail}${c.unavailable ? ` (unavailable: ${c.unavailable})` : ''}`;
  });
}
