import type { McpCheck, McpServer } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import {
  checkEach,
  checkSummary,
  createBody,
  draftProblem,
  formProblems,
  mcpForm,
  mcpKind,
  pairsText,
  parsePairs,
  patchBody,
  projectServers,
  secretRefs,
  toggled,
  tokensShort,
  tokenTone,
  withDraft,
} from './model.js';

const server = (o: Partial<McpServer> = {}): McpServer =>
  ({
    name: 'linear',
    version: 3,
    transport: 'http',
    command: null,
    args: [],
    url: 'https://mcp.linear.app/mcp',
    needs_secret: null,
    default_modes: ['dev'],
    description: 'Linear issues',
    providers: ['claude', 'codex'],
    env: {},
    builtin: false,
    scope: 'global',
    project_id: null,
    install: null,
    headers: { Authorization: 'Bearer {{secret:LINEAR}}' },
    enabled: true,
    tool_allowlist: [],
    resources: {},
    notes: '',
    ...o,
  }) as McpServer;

const check = (o: Partial<McpCheck>): McpCheck =>
  ({
    name: 'linear',
    node_id: 'N1',
    node_name: 'pi',
    ok: true,
    checkable: true,
    tools: ['a', 'b', 'c'],
    schema_tokens: 1200,
    ms: 40,
    error: null,
    skipped_env: [],
    checked_at: '2026-11-26T10:00:00Z',
    ...o,
  }) as McpCheck;

describe('mcp model (task 138)', () => {
  it('kind pills and cost colours', () => {
    expect(mcpKind(server({ builtin: true }))).toEqual({ label: 'built-in', tone: 'gray' });
    expect(mcpKind(server({ install: { kind: 'preinstalled' } }))).toEqual({ label: 'preinstalled', tone: 'gray' });
    expect(mcpKind(server()).label).toBe('custom');
    expect([tokenTone(900), tokenTone(4000), tokenTone(9000)]).toEqual(['tx2', 'yellow', 'red']);
    expect([tokensShort(950), tokensShort(1240), tokensShort(12_400)]).toEqual(['950', '1.2k', '12k']);
  });

  it('summarises checks per node; the allowlist limits the tool count', () => {
    const s = checkSummary(
      [check({}), check({ node_id: 'N2', ok: false, error: 'spawn failed', checked_at: '2026-11-26T11:00:00Z' })],
      ['a'],
    );
    expect(s).toMatchObject({ ok: 1, failed: 1, tools: 1, tokens: 1200 });
    expect(s.latest?.error).toBe('spawn failed');
    expect(checkSummary([check({ ok: false, checkable: false })])).toMatchObject({ ok: 0, failed: 0, uncheckable: 1 });
    expect(checkSummary(undefined)).toMatchObject({ ok: 0, failed: 0, tools: null, tokens: null });
  });

  it('KEY=value and header lists round-trip; bad lines are reported; secret refs found', () => {
    expect(parsePairs('A=1\n# c\n\nB = x=y\nbad line')).toEqual({ map: { A: '1', B: 'x=y' }, bad: ['bad line'] });
    expect(parsePairs('Authorization: Bearer x', ':').map).toEqual({ Authorization: 'Bearer x' });
    expect(pairsText({ A: '1', B: '2' })).toBe('A=1\nB=2');
    expect(secretRefs(['T={{secret:GH}}', 'x {{secret:GH}} {{secret:Other_1}}'])).toEqual(['GH', 'Other_1']);
  });

  it('form validation by transport', () => {
    const f = mcpForm();
    expect(formProblems({ ...f, name: 'Bad Name' }, true)[0]).toContain('Name');
    expect(formProblems({ ...f, name: 'x' }, true)).toContain('A stdio server needs a command.');
    expect(formProblems({ ...f, name: 'x', command: 'npx', installKind: 'npx', installPackage: 'p' }, true)).toContain(
      'Installs need a pinned version.',
    );
    expect(formProblems({ ...f, name: 'x', transport: 'http', url: 'ftp://x' }, true)[0]).toContain('http(s) URL');
    expect(formProblems({ ...f, name: 'x', transport: 'http', url: 'https://x.dev/mcp' }, true)).toEqual([]);
  });

  it('create body: stdio fields only for stdio, project scope', () => {
    const body = createBody({
      ...mcpForm(),
      name: 'fs',
      project: 'P1',
      command: 'npx',
      args: '-y\n@modelcontextprotocol/server-filesystem\n',
      env: 'ROOT=/workspace\nTOKEN={{secret:FS}}',
      installKind: 'npx',
      installPackage: '@modelcontextprotocol/server-filesystem',
      installVersion: '1.0.0',
      allowlist: 'read_file, list_dir',
      url: 'https://ignored',
    });
    expect(body).toMatchObject({
      name: 'fs',
      project: 'P1',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem'],
      env: { ROOT: '/workspace', TOKEN: '{{secret:FS}}' },
      url: null,
      install: { kind: 'npx', package: '@modelcontextprotocol/server-filesystem', version: '1.0.0' },
      tool_allowlist: ['read_file', 'list_dir'],
    });
  });

  it('patch body: only changed fields; built-ins never send locked fields', () => {
    const s = server();
    expect(patchBody(mcpForm(s), s)).toEqual({});
    expect(patchBody({ ...mcpForm(s), description: 'New', modes: ['dev', 'test'] }, s)).toEqual({
      description: 'New',
      default_modes: ['dev', 'test'],
    });
    const b = server({ builtin: true, transport: 'stdio', command: 'npx', url: null, headers: {} });
    expect(patchBody({ ...mcpForm(b), command: 'other', enabled: false }, b)).toEqual({ enabled: false });
    // Renames (VM-104): owner entries send the new name; built-ins never do.
    expect(patchBody({ ...mcpForm(s), name: 'renamed' }, s)).toEqual({ name: 'renamed' });
    expect(patchBody({ ...mcpForm(b), name: 'renamed' }, b)).toEqual({});
    expect(formProblems({ ...mcpForm(s), name: 'Bad Name' }, false)[0]).toContain('Name');
  });

  it('fields nobody touched are never sent, whatever the form cannot show (VM-2586)', () => {
    const args = ['-c', 'set -e\nexec node server.js', '', ' padded ', '"quoted"', 'plain "x"'];
    const install = {
      kind: 'binary' as const,
      package: 'https://example.com/{version}/{arch}.tar.gz',
      version: '1.0.0',
      sha256: { arm64: 'a'.repeat(64) },
      member: 'bin/tool',
    };
    const env = { KEY: 'line 1\nline 2', Q: '"x"', E: '' };
    const s = server({ transport: 'stdio', command: 'sh', url: null, headers: {}, args, env, install });
    const f = mcpForm(s);
    expect(formProblems(f, false)).toEqual([]);
    expect(patchBody(f, s)).toEqual({});
    expect(patchBody({ ...f, description: 'New' }, s)).toEqual({ description: 'New' });
    // An edited field keeps the rest of its value.
    expect(patchBody({ ...f, args: `${f.args}\n--verbose` }, s)).toEqual({ args: [...args, '--verbose'] });
    expect(patchBody({ ...f, env: `${f.env}\nNEW=1` }, s)).toEqual({ env: { ...env, NEW: '1' } });
    expect(patchBody({ ...f, installVersion: '1.1.0' }, s)).toEqual({ install: { ...install, version: '1.1.0' } });
    // Another kind starts clean.
    expect(patchBody({ ...f, installKind: 'npx', installPackage: 'p' }, s)).toEqual({
      install: { kind: 'npx', package: 'p', version: '1.0.0' },
    });
    // A stored value with spaces around it, or fields of the other transport, make nothing dirty either.
    const http = server({ description: ' Linear ', args: ['left'], command: 'x' });
    expect(patchBody(mcpForm(http), http)).toEqual({});
  });

  it('pending pasted/picked secrets go into env/headers as {value}/{secret} and win over text lines (VM-67)', () => {
    const s = server({ transport: 'stdio', command: 'x', url: null, headers: {}, env: { API_KEY: 'old' } });
    const form = {
      ...mcpForm(s),
      pending: [
        { field: 'env' as const, key: 'API_KEY', input: { value: 'pasted' } },
        { field: 'env' as const, key: 'OTHER', input: { secret: 'SHARED' } },
        { field: 'headers' as const, key: 'Authorization', input: { value: 'Bearer t' } },
      ],
    };
    expect(patchBody(form, s)).toEqual({ env: { API_KEY: { value: 'pasted' }, OTHER: { secret: 'SHARED' } } });
    expect(createBody({ ...form, name: 'n' }).env).toEqual({
      API_KEY: { value: 'pasted' },
      OTHER: { secret: 'SHARED' },
    });
  });

  it('a typed secret counts without its own Add button; a half-filled one says what is missing (VM-2587)', () => {
    const s = server({ transport: 'stdio', command: 'x', url: null, headers: {}, env: {} });
    const form = mcpForm(s);
    const env = (key: string, value: { value: string } | { secret: string } | null) => ({
      field: 'env' as const,
      key,
      value,
    });
    const typed = env('API_KEY', { value: 'pasted' });
    expect(patchBody(withDraft(form, typed), s)).toEqual({ env: { API_KEY: { value: 'pasted' } } });
    expect(draftProblem(typed)).toBeNull();
    // It replaces one added before under the same name.
    const again = withDraft(withDraft(form, typed), env('API_KEY', { secret: 'SHARED' }));
    expect(again.pending).toEqual([{ field: 'env', key: 'API_KEY', input: { secret: 'SHARED' } }]);
    for (const empty of [null, env('', null)]) {
      expect(withDraft(form, empty)).toBe(form);
      expect(draftProblem(empty)).toBeNull();
    }
    expect(withDraft(form, env('API_KEY', null))).toBe(form);
    expect(draftProblem(env('API_KEY', null))).toMatch(/API_KEY: paste or pick its value/);
    expect(draftProblem(env('', { value: 'x' }))).toMatch(/give it a name/);
    expect(draftProblem(env('1 x', { value: 'x' }))).toMatch(/letters, digits/);
  });

  it('mode lists toggle; projects see global and their own servers', () => {
    expect(toggled(['a', 'b'], 'c', true)).toEqual(['a', 'b', 'c']);
    expect(toggled(['a', 'b'], 'a', false)).toEqual(['b']);
    expect(toggled(['a'], 'a', true)).toEqual(['a']);
    const list = [
      server({ name: 'z' }),
      server({ name: 'mine', scope: 'project', project_id: 'P1' }),
      server({ name: 'theirs', scope: 'project', project_id: 'P2' }),
      server({ name: 'context7', builtin: true }),
    ];
    expect(projectServers(list, 'P1').map((s) => s.name)).toEqual(['context7', 'mine', 'z']);
  });
});

describe('mode lists cover the config (VM-404)', () => {
  it('MCP_MODES and SKILL_MODES are exactly the keys of mcp.<mode> and skills.<mode>', async () => {
    const { DEFAULT_CONFIG } = await import('@vibem/shared');
    const { MCP_MODES } = await import('./model.js');
    const { SKILL_MODES } = await import('../skills/model.js');
    expect([...MCP_MODES].sort()).toEqual(Object.keys(DEFAULT_CONFIG.mcp).sort());
    expect([...SKILL_MODES].sort()).toEqual(Object.keys(DEFAULT_CONFIG.skills).sort());
    expect(MCP_MODES).not.toContain('research');
  });
});

describe('scroll cue (VM-404)', () => {
  it('shows while content lies right of the visible part', async () => {
    const { moreToRight } = await import('../../ui/ScrollX.js');
    expect(moreToRight({ scrollLeft: 0, clientWidth: 364, scrollWidth: 480 })).toBe(true);
    expect(moreToRight({ scrollLeft: 116, clientWidth: 364, scrollWidth: 480 })).toBe(false);
    expect(moreToRight({ scrollLeft: 0, clientWidth: 900, scrollWidth: 900 })).toBe(false);
  });
});

describe('checkEach (VM-3014)', () => {
  const noNode = new ApiError(409, 'conflict', 'no node is connected', { reason: 'node_unavailable' });

  it('goes on after a failed server and names each', async () => {
    const asked: string[] = [];
    const failures = await checkEach(['a', 'b', 'c'], (name) => {
      asked.push(name);
      return name === 'c' ? Promise.resolve() : Promise.reject(new ApiError(502, 'upstream', 'it did not start'));
    });
    expect(asked).toEqual(['a', 'b', 'c']);
    expect(failures).toEqual(['a: It did not start.', 'b: It did not start.']);
  });

  it('stops with one line when no node is connected', async () => {
    const asked: string[] = [];
    const failures = await checkEach(['a', 'b', 'c'], (name) => {
      asked.push(name);
      return name === 'a' ? Promise.resolve() : Promise.reject(noNode);
    });
    expect(asked).toEqual(['a', 'b']);
    expect(failures).toEqual(['No node is connected.']);
  });
});
