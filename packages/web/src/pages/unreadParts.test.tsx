// One failed read of a page is no fact (VM-2628): the parts that need it say unknown, not off, none or never.
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { ProjectIntegrationRole } from '@vibem/shared';
import type { ConfigEditing } from '../ui/ConfigEditor.js';
import { LanesChip, type MaxLanes } from './board/Lanes.js';
import { RoleRow } from './integrations/ProjectRoles.js';

const text = (node: ReactNode) =>
  renderToString(<StaticRouter location="/">{node}</StaticRouter>)
    .replace(/<!-- -->/g, '')
    .replace(/<[^>]+>/g, '');

describe('a read that failed', () => {
  it('the lane chip names no limit and never says lanes off', () => {
    const chip = (max: MaxLanes) => text(<LanesChip open={1} maxLanes={max} />);
    expect(chip(null)).toBe('1 open (limit unknown)');
    expect(chip(undefined)).toBe('1 open (limit …)');
    expect(chip(1)).toContain('lanes off');
    expect(chip(8)).toContain('1 of 8');
  });

  it('a role says there is no integration only once the list is read', () => {
    const role = {
      role: 'notify',
      kind: 'notify',
      multiple: true,
      effective: [],
      source: 'default',
      warnings: [],
    } as unknown as ProjectIntegrationRole;
    const editing = { pending: new Map(), saving: false } as unknown as ConfigEditing;
    const row = (known: boolean) =>
      text(<RoleRow role={role} options={[]} known={known} rows={[]} editing={editing} />);
    expect(row(true)).toContain('No notify integration is available');
    expect(row(false)).not.toContain('No notify integration');
  });
});
