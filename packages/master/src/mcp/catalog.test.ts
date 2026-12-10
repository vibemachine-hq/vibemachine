import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@vibem/shared';
import { sessionMcpEnv, VIBEM_MCP } from './catalog.js';

describe('sessionMcpEnv (task 350, decision 61)', () => {
  const vibem = { name: VIBEM_MCP, builtin: true, env: { VIBEM_API: '${VIBEM_API}', VIBEM_MCP_TOOLS: '' } };
  const config = DEFAULT_CONFIG;

  it('passes the mode allowlist to the built-in vibem server', () => {
    // Controllers: the small structured-write set (task VM-854); the CLI is their primary interface.
    expect(sessionMcpEnv(vibem, config, 'controller').VIBEM_MCP_TOOLS).toBe(
      'create_task,update_task,bulk_tasks,add_task_attachments,send_chat_files,create_memory,update_memory,' +
        'create_inbox_item,answer_inbox_item,add_inbox_message',
    );
    expect(sessionMcpEnv(vibem, config, 'dev').VIBEM_MCP_TOOLS).toBe('tasks,memory,inbox,push_run');
  });

  it('gives the global controller its own allowlist', () => {
    const own = { ...config, vibem_mcp: { tools: { ...config.vibem_mcp.tools, global_controller: ['projects'] } } };
    expect(sessionMcpEnv(vibem, own, 'controller', { global: true }).VIBEM_MCP_TOOLS).toBe('projects');
    // Only controller sessions are affected by the flag.
    expect(sessionMcpEnv(vibem, own, 'chat', { global: true }).VIBEM_MCP_TOOLS).not.toContain('projects');
  });

  it('leaves other catalog entries alone', () => {
    expect(sessionMcpEnv({ name: 'gitea', builtin: true, env: { A: '1' } }, config, 'controller')).toEqual({ A: '1' });
  });
});
