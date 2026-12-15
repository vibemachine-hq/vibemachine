// vibem-mcp over stdio (task 551): message tools take local `{path}` attachments besides `{name, mime, data}`.
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC answers are inspected loosely in assertions */
import { CALL_CONTEXT_HEADER, decodeCallContext, type VibemClient } from '@vibem/shared/light';
import { describe, expect, it } from 'vitest';
import { mcpHandlerFor } from './mcp.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function setup() {
  const calls: [string, any][] = [];
  const op = (name: string) => (input: unknown) => {
    calls.push([name, input]);
    return Promise.resolve({ id: 'R1', status: 'running' });
  };
  const client = {
    ops: {
      getAuthMe: () => Promise.resolve({ scope: 'owner' }),
      inputRun: op('inputRun'),
      sayProjectController: op('sayProjectController'),
      addTaskAttachments: op('addTaskAttachments'),
    },
  } as unknown as VibemClient;
  const files = new Map<string, Uint8Array>([['/work/shot.png', PNG]]);
  const handler = mcpHandlerFor(
    client,
    {},
    {
      readBytes: (p) => {
        const b = files.get(p);
        return b ? Promise.resolve(b) : Promise.reject(Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }));
      },
    },
  );
  let id = 0;
  const rpc = async (method: string, params?: object) =>
    (await handler.handle({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) })) as any;
  return { calls, rpc };
}

describe('vibem-mcp attachments (task 551)', () => {
  it('lists {path} as an attachment form on the message tools only', async () => {
    const { rpc } = setup();
    const tools = (await rpc('tools/list')).result.tools as { name: string; inputSchema: any }[];
    for (const name of ['input_run', 'steer_run', 'say_project_controller', 'say_global_controller', 'start_chat']) {
      const att = tools.find((t) => t.name === name)!.inputSchema.properties.body.properties.attachments;
      expect(att.description, name).toMatch(/\{path\} of a local file/);
      expect(att.items.anyOf[0]).toMatchObject({ required: ['path'] });
      // Inline data or a staged upload (VM-2106): only the name is required by the schema itself.
      expect(att.items.anyOf[1].required).toEqual(expect.arrayContaining(['name']));
      expect(Object.keys(att.items.anyOf[1].properties)).toEqual(expect.arrayContaining(['name', 'data', 'upload_id']));
    }
    const task = tools.find((t) => t.name === 'create_task')!.inputSchema;
    expect(JSON.stringify(task)).not.toContain('a local file');
  });

  it('reads {path} items into {name, mime, data}; inline items pass; a missing file is a tool error', async () => {
    const { calls, rpc } = setup();
    const inline = { name: 'note.txt', mime: 'text/plain', data: Buffer.from('hi').toString('base64') };
    const res = await rpc('tools/call', {
      name: 'input_run',
      arguments: { id: 'R1', body: { text: 'look', attachments: [{ path: '/work/shot.png' }, inline] } },
    });
    expect(res.result.isError).toBeUndefined();
    expect(calls).toEqual([
      [
        'inputRun',
        {
          params: { id: 'R1' },
          body: {
            text: 'look',
            attachments: [{ name: 'shot.png', mime: 'image/png', data: PNG.toString('base64') }, inline],
          },
        },
      ],
    ]);
    const missing = await rpc('tools/call', {
      name: 'say_project_controller',
      arguments: { id: 'demo', body: { text: 'x', attachments: [{ path: '/work/nope.log' }] } },
    });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content[0].text).toBe('cannot attach /work/nope.log: no such file');
    expect(calls).toHaveLength(1);
  });

  it("add_task_attachments takes {path} too: a controller attaches the owner's screenshot to a task (VM-149)", async () => {
    const { calls, rpc } = setup();
    const tools = (await rpc('tools/list')).result.tools as { name: string; group?: string; inputSchema: any }[];
    const tool = tools.find((t) => t.name === 'add_task_attachments')!;
    expect(tool.inputSchema.properties.body.properties.attachments.items.anyOf[0]).toMatchObject({
      required: ['path'],
    });
    const res = await rpc('tools/call', {
      name: 'add_task_attachments',
      arguments: { id: 'VM-7', body: { attachments: [{ path: '/work/shot.png' }] } },
    });
    expect(res.result.isError).toBeUndefined();
    expect(calls).toEqual([
      [
        'addTaskAttachments',
        {
          params: { id: 'VM-7' },
          body: { attachments: [{ name: 'shot.png', mime: 'image/png', data: PNG.toString('base64') }] },
        },
      ],
    ]);
  });
});

describe('vibem-mcp call context (task VM-1767)', () => {
  it("a write's why travels as the call context header for an owner_action card; reads take no why", async () => {
    const seen: unknown[] = [];
    const client = {
      ops: {
        getAuthMe: () => Promise.resolve({ scope: 'controller:P1' }),
        patchProjectConfig: (_input: unknown, opts: unknown) => {
          seen.push(opts);
          return Promise.resolve({});
        },
      },
    } as unknown as VibemClient;
    const handler = mcpHandlerFor(client, {});
    const tools = ((await handler.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as any).result.tools as {
      name: string;
      inputSchema: any;
    }[];
    expect(tools.find((t) => t.name === 'patch_project_config')!.inputSchema.properties.why).toMatchObject({
      type: 'string',
    });
    expect(tools.find((t) => t.name === 'get_project_config')?.inputSchema.properties.why).toBeUndefined();
    await handler.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'patch_project_config', arguments: { id: 'p', body: { a: 1 }, why: 'needed now' } },
    });
    const headers = (seen[0] as { headers: Record<string, string> }).headers;
    expect(decodeCallContext(headers[CALL_CONTEXT_HEADER])).toEqual({
      why: 'needed now',
      title: 'patch_project_config',
    });
  });
});
