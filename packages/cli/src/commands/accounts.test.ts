// `vibem account ls` roles (VM-503): the modes whose limits.accounts list names an account, reserved marked.
import { describe, expect, it } from 'vitest';
import { rolesByAccount } from './accounts.js';

describe('account roles (VM-503)', () => {
  it('lists the modes per account and marks reserved ones', () => {
    const roles = rolesByAccount({
      accounts: { dev: [], design: ['claude-b'], controller: ['claude-b', 'claude-a'] },
      reserved_accounts: ['claude-b', 'claude-c'],
    });
    expect(Object.fromEntries(roles)).toEqual({
      'claude-b': 'roles: design, controller · reserved',
      'claude-a': 'roles: controller',
      'claude-c': 'roles: none · reserved',
    });
    expect(rolesByAccount({}).size).toBe(0);
  });
});
