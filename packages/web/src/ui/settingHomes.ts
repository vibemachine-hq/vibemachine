/**
 * Settings edited outside the settings groups (task VM-1757): the integration roles are "Used for" on each
 * integration's card (a project's own choice in its Settings › Integrations), the issue intake sits on the Trackers tab
 * and in the project's Integrations section. The settings pages leave them out; search links go there.
 */

/** Integrations tab of each role's kind. */
const ROLE_TABS: Readonly<Record<string, string>> = {
  repo_host: 'git',
  registry: 'registry',
  issue_sources: 'trackers',
  notify: 'notifications',
  deploy: 'deploy',
};

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}.`);

/** Where a key is edited when not in the settings groups: the platform page and the project settings section. */
export function settingHome(path: string): { global: string; project: string } | null {
  if (under(path, 'integrations.roles')) {
    const role = path.split('.')[2];
    return { global: `/integrations/${(role && ROLE_TABS[role]) || 'git'}`, project: 'integrations' };
  }
  if (under(path, 'integrations.issue_intake')) {
    return { global: '/integrations/trackers#issue-intake', project: 'integrations' };
  }
  return null;
}
