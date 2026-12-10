// Built-in skills (task 146): every SKILL.md parses, stays small, and every `vibem …` command it teaches exists in
// this CLI with the options it shows — so a renamed command or flag breaks this test, not an agent's session.
import { describe, expect, it } from 'vitest';
import { parseSkillFrontmatter, skillTokens } from '@vibem/shared';
import { BUILTIN_SKILLS } from '../../master/src/skills/builtin.js';
import { findCommand, optionsOf } from '../src/command.js';
import { COMMANDS } from '../src/commands/index.js';

/** Inline code spans that start with `vibem ` (they may wrap across lines in the markdown). */
function vibemSpans(content: string): string[] {
  return [...content.matchAll(/`(vibem [^`]+)`/g)].map((m) => m[1]!.replace(/\s+/g, ' ').trim());
}

/**
 * Expand the `a|b` shorthand in command words (`vibem tool add|rm <name>` = `vibem tool add …` and
 * `vibem tool rm …`, VM-908), so each alternative is checked. Words with `<`, `[` or `-` are arguments or options
 * (`<name|attr>`), never expanded; expansion stops at the first of them.
 */
function expandAlternatives(span: string): string[] {
  const words = span.split(' ');
  let variants: string[][] = [[]];
  let inCommand = true;
  for (const w of words) {
    if (inCommand && /^[<[-]/.test(w)) inCommand = false;
    const alts = inCommand && w.includes('|') ? w.split('|') : [w];
    variants = variants.flatMap((v) => alts.map((a) => [...v, a]));
  }
  return variants.map((v) => v.join(' '));
}

describe('built-in skills', () => {
  it('ship the SPEC §13.2 set with valid frontmatter and a modest context cost', () => {
    expect(BUILTIN_SKILLS.map((s) => s.name).sort()).toEqual(
      [
        'chat-files',
        'file-bug',
        'inbox-triage',
        'merge-resolution',
        'node-and-accounts',
        'node-provision',
        'owner-checks',
        'pipeline-planning',
        'project-config',
        'project-setup',
        'roadmap-planning',
        'test-session',
        'troubleshoot-runs',
        'ui-testing',
        'vibem-protocol',
      ].sort(),
    );
    for (const s of BUILTIN_SKILLS) {
      const fm = parseSkillFrontmatter(s.content);
      expect(fm, s.name).not.toHaveProperty('error');
      if ('error' in fm) continue;
      expect(fm.name).toBe(s.name);
      // The description is in every session's context: say what and when, briefly.
      expect(fm.description.length, s.name).toBeLessThanOrEqual(400);
      expect(fm.description, s.name).toMatch(/\bUse (when|whenever|in)\b/);
      const t = skillTokens({ name: s.name, description: fm.description, content: s.content });
      expect(t.always, s.name).toBeLessThan(110);
      // Owner decision 2026-12-02 (VM-516): the on-use budget is 4000 tokens (node-provision grew with the QEMU step).
      expect(t.on_use, s.name).toBeLessThan(4000);
      expect(s.content, s.name).not.toMatch(/\\`|\$\{/); // template-literal escapes leaked into the text
    }
  });

  it('owner-checks hands fresh-machine install/join checks to a run with a test machine (VM-598)', () => {
    const body = BUILTIN_SKILLS.find((s) => s.name === 'owner-checks')!.content;
    expect(body).toContain('vibem test-machine create --node <n>');
    expect(body).toContain('vibem run start --task <KEY>');
    expect(body).toContain('never start privileged containers yourself');
    expect(body).toContain('stay\n  owner-only');
  });

  it('teach only vibem commands and options that exist', () => {
    const problems: string[] = [];
    for (const s of BUILTIN_SKILLS) {
      for (const span of vibemSpans(s.content).flatMap(expandAlternatives)) {
        const words = span.split(' ').slice(1);
        // `vibem <group> --help` lists a group's commands (VM-890): fine when some command starts with the group.
        const group = words.slice(0, -1);
        if (words.at(-1) === '--help' && COMMANDS.some((c) => group.every((w, i) => c.path[i] === w))) continue;
        const cmd = findCommand(COMMANDS, words);
        if (!cmd) {
          problems.push(`${s.name}: unknown command \`${span}\``);
          continue;
        }
        const opts = optionsOf(cmd);
        const shorts = new Set(
          Object.values(opts)
            .map((o) => o.short)
            .filter(Boolean),
        );
        for (const w of words.slice(cmd.path.length)) {
          if (w === '--') break; // the rest is the command run on a node (`vibem node exec <n> -- <command>`)
          if (w.startsWith('--')) {
            const name = w.slice(2).split('=')[0]!;
            if (!(name in opts)) problems.push(`${s.name}: \`${span}\`: no option --${name}`);
          } else if (/^-[a-zA-Z]$/.test(w) && !shorts.has(w.slice(1))) {
            problems.push(`${s.name}: \`${span}\`: no option ${w}`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
