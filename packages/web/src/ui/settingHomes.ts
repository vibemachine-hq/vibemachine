/**
 * Settings edited outside the settings groups (task VM-1757): the integration roles are "Used for" on each
 * integration's card (a project's own choice in its Settings › Integrations), the issue intake sits on the Trackers tab
 * and in the project's Integrations section; the settings groups leave both out. Permissions, the tool records and the
 * notification table (events per channel, approve-from-here flags) have a section of their own (VM-2595). Search links
 * go there.
 */

/** Integrations tab of each role's kind. */
const ROLE_TABS: Readonly<Record<string, string>> = {
  repo_host: 'git',
  registry: 'registry',
  issue_sources: 'trackers',
  notify: 'notifications',
  deploy: 'deploy',
};

/** The `tools.*` records the Tools section edits per tool, node or update. */
const TOOL_RECORDS = ['tools.policy', 'tools.pins', 'tools.custom', 'tools.skip', 'tools.exclude'] as const;

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}.`);

/** Edited on the Integrations page only: the settings groups have no row for it. */
export const onIntegrationsPage = (path: string): boolean =>
  under(path, 'integrations.roles') || under(path, 'integrations.issue_intake');

export interface SettingHome {
  /** Platform page. */
  global: string;
  /** Project settings section. */
  project: string;
  /** Rest of the query on the project page. */
  query?: string;
  /** Where that is, as the end of "… is edited". */
  where: { global: string; project: string };
}

/** Where a key is edited when not in the settings groups: the platform page and the project settings section. */
export function settingHome(path: string): SettingHome | null {
  const integrations = { global: 'on the Integrations page', project: "in this project's Integrations section" };
  if (under(path, 'integrations.roles')) {
    const role = path.split('.')[2];
    return {
      global: `/integrations/${(role && ROLE_TABS[role]) || 'git'}`,
      project: 'integrations',
      where: integrations,
    };
  }
  if (under(path, 'integrations.issue_intake')) {
    return { global: '/integrations/trackers#issue-intake', project: 'integrations', where: integrations };
  }
  if (under(path, 'permissions') || under(path, 'permissions_until')) {
    // The section shows the role the key belongs to.
    const role = path.split('.')[1];
    const query = role ? `role=${encodeURIComponent(role)}` : undefined;
    return {
      global: `/settings/permissions${query ? `?${query}` : ''}`,
      project: 'permissions',
      ...(query ? { query } : {}),
      where: { global: 'in Settings › Permissions', project: "in this project's Permissions section" },
    };
  }
  if (TOOL_RECORDS.some((p) => under(path, p))) {
    return {
      global: '/settings/tools',
      project: 'tools',
      where: { global: 'in Settings › Tools', project: "in this project's Tools section" },
    };
  }
  if (under(path, 'notifications.approvals') || under(path, 'notifications.routes')) {
    return {
      global: `/settings/notifications?setting=${encodeURIComponent(path)}`,
      project: 'general',
      where: { global: 'in Settings › Notifications', project: 'in the platform settings' },
    };
  }
  return null;
}
