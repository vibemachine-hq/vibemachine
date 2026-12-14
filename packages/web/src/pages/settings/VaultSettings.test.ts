import { describe, expect, it } from 'vitest';
import { tokenScopeLabel } from './VaultSettings.js';

describe('tokenScopeLabel (VM-1829)', () => {
  const projects = [{ id: '01PROJECTSHOP0000000000000A', name: 'Shop' }];
  it('names owner, the global controller and a project controller by its project name', () => {
    expect(tokenScopeLabel('owner', projects)).toBe('Owner');
    expect(tokenScopeLabel('controller:global', projects)).toBe('Global controller');
    expect(tokenScopeLabel('controller:01PROJECTSHOP0000000000000A', projects)).toBe('Controller of Shop');
  });
  it('falls back to the id tail for an unknown project and keeps other scopes as they are', () => {
    expect(tokenScopeLabel('controller:01UNKNOWN000000000000ABCDEF', projects)).toBe('Controller of ABCDEF');
    expect(tokenScopeLabel('run:01X', projects)).toBe('run:01X');
  });
});
