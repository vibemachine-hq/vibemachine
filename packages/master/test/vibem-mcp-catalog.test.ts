// The built-in vibem-mcp catalog entry (task 350): on for controller/chat sessions, off for work runs, its context
// cost computed on the master from the mode's allowlist, and its check run without a node round trip.
import { allMcpTools, toolsContextCost } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { McpService, seedMcpCatalog, vibemMcpCost } from '../src/mcp/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
  seedMcpCatalog(db.repos);
});
afterEach(() => db.close());

describe('vibem-mcp in sessions (task 350)', () => {
  it('is seeded as a preinstalled stdio entry taking the session API and token', () => {
    expect(db.repos.mcpCatalog.get('vibem')).toMatchObject({
      builtin: true,
      transport: 'stdio',
      command: 'vibem-mcp',
      install: { kind: 'preinstalled' },
      env: { VIBEM_API: '${VIBEM_API}', VIBEM_TOKEN: '${VIBEM_TOKEN}', VIBEM_MCP_TOOLS: '' },
    });
  });

  it('controller and chat sessions get it with the lean allowlist cost; work runs do not', () => {
    const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const mcp = new McpService({ repos: db.repos });
    const ctl = mcp.forProject(project, 'controller');
    expect(ctl.servers.map((s) => s.name)).toEqual(['vibem']);
    expect(ctl.unchecked).toEqual([]);
    // Decision 61: the lean set plus config, runs and prompts; the project's lanes (task 474); the pause point tools
    // (VM-175).
    const lean = vibemMcpCost(
      [
        'tasks',
        'milestones',
        'inbox',
        'memory',
        'search',
        'config',
        'runs',
        'prompts',
        'lanes',
        'list_pause_points',
        'create_pause_point',
        'delete_pause_point',
        'list_task_attachments',
        'delete_artifact',
      ],
      'controller',
    );
    expect(ctl.schema_tokens).toBe(lean);
    // The default still costs well under half of the full tool list.
    expect(lean).toBeLessThan(toolsContextCost(allMcpTools()) / 2);
    // ≈ 13.5k with lanes (task 474), the unready action (task 542), wait_owner (VM-113), add_task_attachments (VM-149:
    // controllers attach the owner's screenshots to tasks by path), push_run (VM-154: the runs group, ≈ 80),
    // get_run_activity (VM-240: is a run waiting for a wake-up or background task, ≈ 75), cancel_task's duplicate_of
    // (VM-243, its own TaskCancelBody so the other task actions stay as they were), the run inputs tools (VM-172,
    // ≈ 14.1k), the three pause point tools (VM-175, ≈ 400) and a task's GPU requirement (`requirements.gpu` in the
    // task tools, VM-271, ≈ 150), status/reason/source/attempts in update_task and bulk_tasks (VM-344, ≈ 175) and the
    // artifact removal tools list_task_attachments + delete_artifact (VM-344, ≈ 540), for_task_id and allow_tasks in
    // the task tools (VM-225, ≈ 110) and delete_prompt (VM-151: a project prompt override goes back to global, ≈ 90).
    // ≈ 16.07k with the memory id filter (VM-697: memory links open an entry of any age, ≈ 15) and the search offset
    // (VM-699: Load more on the search screen, ≈ 50); both are real API features the controller may use, so the
    // budget went 16k → 16.5k (VM-764) instead of hiding them from the MCP tools.
    expect(lean).toBeLessThan(16_500);
    expect(mcp.forProject(project, 'chat').servers.map((s) => s.name)).toEqual(['vibem']);
    expect(mcp.forProject(project, 'dev').servers.map((s) => s.name)).not.toContain('vibem');
    // A run token sees fewer tools than a controller for the same allowlist ([] = all).
    expect(vibemMcpCost([], 'run')).toBeLessThan(vibemMcpCost([], 'controller'));
  });

  it('the check is answered by the master: ok on every connected node, the full tool list', async () => {
    const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const mcp = new McpService({ repos: db.repos });
    let nodeCalls = 0;
    mcp.nodes = {
      connectedNodes: () => [node],
      channelSecure: () => true,
      mcpCheck: () => {
        nodeCalls++;
        return Promise.reject(new Error('must not be called'));
      },
    } as never;
    const res = await mcp.check('vibem');
    expect(nodeCalls).toBe(0);
    expect(res.checks).toEqual([
      expect.objectContaining({
        node_name: 'pi',
        ok: true,
        tools: allMcpTools().map((t) => t.name),
        schema_tokens: toolsContextCost(allMcpTools()),
        skipped_env: ['VIBEM_API', 'VIBEM_TOKEN', 'VIBEM_MCP_TOOLS'],
      }),
    ]);
  });
});
