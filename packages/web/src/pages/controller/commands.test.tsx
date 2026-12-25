// The base set of slash commands in controller and chat views (task VM-80).
import type { Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { builtinCommands, settingCommand, statusText, SystemLines, type BuiltinState } from './commands.js';

const state = (over: Partial<BuiltinState> = {}): BuiltinState => ({
  open: true,
  chat: false,
  hasRun: true,
  refresh: true,
  compact: true,
  canCompact: true,
  provider: 'claude',
  configProject: 'P1',
  attach: true,
  ...over,
});
const unavailable = (s: BuiltinState) =>
  Object.fromEntries(builtinCommands(s).map((c) => [c.name, c.unavailable ?? null]));

describe('controller slash commands (task VM-80)', () => {
  it('the base set, all available in an open controller session', () => {
    const cmds = builtinCommands(state());
    expect(cmds.map((c) => c.name)).toEqual([
      'help',
      'status',
      'fresh',
      'compact',
      'stop',
      'model',
      'effort',
      'attach',
    ]);
    expect(cmds.every((c) => !c.unavailable)).toBe(true);
    expect(cmds.find((c) => c.name === 'compact')?.args).toBe('[what to keep]');
  });

  it('says why a command cannot run: no session, a chat without Fresh context, Codex cannot compact', () => {
    const none = unavailable(state({ open: false, hasRun: false }));
    expect(none.fresh).toMatch(/no session yet/);
    expect(none.stop).toMatch(/no session yet/);
    expect(none.help).toBeNull();
    expect(none.model).toBeNull();
    expect(unavailable(state({ chat: true, refresh: false })).fresh).toMatch(/start a new chat/);
    expect(unavailable(state({ provider: 'codex', canCompact: false })).compact).toMatch(/codex sessions cannot/);
  });

  const run = { provider: 'claude', model: 'claude-opus-5-5', effort: 'high' } as Run;

  it('/model and /effort without an argument show the value and the choices', () => {
    const m = settingCommand('model', '', { run, chat: false });
    expect(m.kind).toBe('show');
    expect(m.body.join(' ')).toMatch(/This session: claude-opus-5-5 \(claude\)/);
    expect(m.body.join(' ')).toMatch(/claude-sonnet-5-5/);
    const e = settingCommand('effort', '', { run, chat: false });
    expect(e.body.join(' ')).toMatch(/low, medium, high, xhigh, max/);
  });

  it('/model and /effort set the controller config from the next session, validated by provider', () => {
    expect(settingCommand('model', 'sonnet', { run, chat: false })).toMatchObject({ kind: 'set', value: 'sonnet' });
    expect(settingCommand('model', 'claude-sonnet-5-5', { run, chat: false }).body[0]).toMatch(
      /from the next controller session; this one keeps claude-opus-5-5/,
    );
    expect(settingCommand('model', 'gpt-6-luna', { run, chat: false })).toMatchObject({ kind: 'error' });
    // A retired model is refused with its replacement (VM-1725).
    expect(settingCommand('model', 'claude-opus-4-1', { run, chat: false }).body[0]).toMatch(
      /is retired .* use claude-opus-5-6/,
    );
    expect(settingCommand('effort', 'ultra', { run, chat: false })).toMatchObject({ kind: 'error' });
    expect(settingCommand('effort', 'low', { run, chat: false })).toMatchObject({ kind: 'set', value: 'low' });
    expect(settingCommand('effort', 'default', { run, chat: false })).toMatchObject({ kind: 'set', value: null });
  });

  it('a chat keeps its model and effort', () => {
    expect(settingCommand('model', '', { run, chat: true }).body[1]).toMatch(/start a new chat/);
    expect(settingCommand('model', 'sonnet', { run, chat: true })).toMatchObject({ kind: 'error' });
  });

  it('/status: state, provider/account, model, effort, context, cost, node', () => {
    const r = {
      ...run,
      status: 'idle',
      account_id: 'A1',
      node_id: 'N1',
      usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 1.234 },
    } as Run;
    const t = statusText(
      r,
      { used: 52_000, window: 200_000, threshold: 160_000, compacted: 1 },
      { node: 'pi', account: 'max' },
    );
    expect(t).toEqual([
      'State: idle',
      'Provider: claude · account max',
      'Model: claude-opus-5-5 · effort high',
      'Context: 52k / 200k · refresh at 160k · compacted 1×',
      'Cost: $1.23',
      'Node: pi',
    ]);
    // Simple mode says machine (VM-2980).
    const none = { used: 0, window: null, threshold: null, compacted: 0 };
    expect(statusText(r, none, { node: 'pi' }, 'simple').at(-1)).toBe('Machine: pi');
    const about = (mode: 'simple' | 'expert') =>
      builtinCommands(state({ mode })).find((c) => c.name === 'status')?.description;
    expect(about('simple')).toMatch(/cost, machine$/);
    expect(about('expert')).toMatch(/cost, node$/);
    expect(statusText(null, { used: 0, window: null, threshold: null, compacted: 0 })[0]).toMatch(/No session yet/);
  });

  it('system lines are marked as local, not agent messages', () => {
    const out = renderToString(
      <SystemLines lines={[{ id: '1', command: '/status', body: ['State: idle'], tone: 'info' }]} />,
    );
    expect(out).toContain('data-testid="system-line"');
    expect(out).toContain('/status · only you see this');
    expect(renderToString(<SystemLines lines={[]} />)).toBe('');
  });
});
