import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@vibem/shared';
import { sessionMcpEnv, VIBEM_MCP } from './catalog.js';

describe('sessionMcpEnv (task 350, decision 61)', () => {
  const vibem = { name: VIBEM_MCP, builtin: true, env: { VIBEM_API: '${VIBEM_API}', VIBEM_MCP_TOOLS: '' } };
  const config = DEFAULT_CONFIG;

  it('passes the mode allowlist to the built-in vibem server', () => {
    expect(sessionMcpEnv(vibem, config, 'controller').VIBEM_MCP_TOOLS).toBe(
      'tasks,milestones,inbox,memory,search,config,runs,prompts,lanes,list_pause_points,create_pause_point,delete_pause_point,' +
        'list_task_attachments,delete_artifact',
    );
    expect(sessionMcpEnv(vibem, config, 'dev').VIBEM_MCP_TOOLS).toBe('tasks,memory,inbox,push_run');
  });

  it('gives the global controller its own allowlist with projects and nodes', () => {
    const env = sessionMcpEnv(vibem, config, 'controller', { global: true });
    expect((env.VIBEM_MCP_TOOLS ?? '').split(',')).toEqual(
      expect.arrayContaining(['config', 'runs', 'prompts', 'projects', 'nodes']),
    );
    // Only controller sessions are affected by the flag.
    expect(sessionMcpEnv(vibem, config, 'chat', { global: true }).VIBEM_MCP_TOOLS).not.toContain('nodes');
  });

  it('leaves other catalog entries alone', () => {
    expect(sessionMcpEnv({ name: 'gitea', builtin: true, env: { A: '1' } }, config, 'controller')).toEqual({ A: '1' });
  });
});
