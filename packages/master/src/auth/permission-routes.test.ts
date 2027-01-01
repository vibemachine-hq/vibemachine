import { CAPABILITIES, PERMISSION_ROLES, capability, routes, type PermissionRole } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { scopeAllows } from './authorize.js';
import { ROUTE_CAPABILITIES } from './permission-routes.js';
import type { Grant } from './tokens.js';

const P = '01JZ0000000000000000000000';

function grantOf(role: PermissionRole): Grant {
  if (role === 'global_controller') return { kind: 'controller', project: null };
  if (role === 'project_controller') return { kind: 'controller', project: P };
  return { kind: 'run', run: '01JZ0000000000000000000001', project: P };
}

describe('route capabilities (VM-898)', () => {
  it('maps only known routes to known capabilities', () => {
    for (const [op, cap] of Object.entries(ROUTE_CAPABILITIES)) {
      expect(routes, op).toHaveProperty(op);
      expect(capability(cap!), `${op} → ${cap}`).toBeDefined();
    }
  });

  // The upgrade test: with no permissions configured, every role reaches exactly the routes its token's scope reached
  // before VM-898 — the shipped default of each route's capability equals the scope, route by route and role by role.
  it('shipped defaults equal the route scopes for every role', () => {
    const mismatches: string[] = [];
    for (const [op, id] of Object.entries(ROUTE_CAPABILITIES)) {
      const route = (routes as Record<string, { scopes: Parameters<typeof scopeAllows>[1] }>)[op]!;
      const cap = capability(id!)!;
      for (const role of PERMISSION_ROLES) {
        const scope = scopeAllows(grantOf(role), route.scopes);
        const allowed = cap.defaults[role] === 'allow';
        if (scope !== allowed) mismatches.push(`${op} (${id}) ${role}: scope ${scope}, default ${cap.defaults[role]}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('every governed route of a run or controller scope is mapped', () => {
    // Routes a run or controller reaches today and that are deliberately left to their scope (a run's own protocol
    // calls, routes whose finer rule a service resolves, reads every token needs).
    const scopeOnly = new Set([
      'getNextTask',
      // VM-3120: the test devices of the caller's project; a run takes, gives back and logs in to its own only.
      'getTestDevices',
      'takeTestDevice',
      'releaseTestDevice',
      'getTestDeviceConnection',
      'reportTestDevice',
      // Staging a large attachment (VM-2106): the message or task route that names its upload_id decides.
      'uploadAttachment',
      // The atomic take (VM-1895): `next` + `start`, whose service resolves the start capability.
      'takeNextTask',
      'requestController',
      // VM-3161: the narrow rights of work runs; `NarrowRights` resolves each capability (chats have the scope, not it).
      'editOwnMemory',
      'withdrawInboxItem',
      'createRunOwnerTask',
      'startRunCi',
      'unblockTask',
      'raiseTask',
      'raiseRunGuard',
      'writeRunSummary',
      'writeRunVerdict',
      'addAssumption',
      'startTask',
      'reviewTask',
      'blockTask',
      'verifyTask',
      'completeTask',
      'rejectTask',
      'cancelTask',
      'releaseTask',
      'putPrompt',
      'getPermissions',
      'getProject',
      // Names of what the project lacks, like the project itself (VM-1517).
      'getProjectSecretNeeds',
      'listProjects',
      'getProjectHarness',
      'getHarness',
      'previewHarness',
      'previewProjectHarness',
      'listGitLinks',
      'listProjectSkills',
      'listGlobalPrompts',
      'getGlobalPrompt',
      'getDangerSwitches',
      'listTemplates',
      'getTemplate',
      'listMcp',
      'getMcp',
      'exportMemory',
      'updateAccount',
      'deleteNode',
      'listNativeBundles',
      'getNativeBundle',
      'startChat',
      'undoHistory',
      'compactGlobalController',
      'callIntegrationOp',
      // VM-3094: the service checks the right of the op ci.artifacts.
      'getCiArtifactZip',
      'integrationMcp',
      'compactProjectController',
      'getProvision',
      'createProvision',
      'approveProvision',
      'cancelProvision',
      'execProvision',
      'finishProvision',
      'createProvisionJoinToken',
      'joinProvision',
      'proposeProvisionPlan',
      'updateProvisionStep',
      'retryProvisionStep',
      // VM-809: each check reads through the API with the caller's credentials, so those reads decide.
      'waitFor',
      // VM-994: a session's own chat requests; the handlers limit run tokens to their own run.
      'createChatRequest',
      'getRunChatRequests',
      // VM-1413: the pending follow-ups the caller may see (the handler checks the session and the controller).
      'getRunFollowUps',
      'getChatRequest',
      'cancelChatRequest',
      // VM-999: results of the session's own answered plan.
      'reportChatRequestResults',
      // VM-3159: the requests from runs in the controller's own chat (the scopes and the project decide).
      'getRunControllerEvents',
      'getControllerEvent',
      'updateControllerEvent',
      'sayControllerEvent',
      // VM-1001: the status of the session's own progress card (its job or run was checked at create time).
      'getChatRequestProgress',
      // VM-1003: the rows of the session's own table or chart (datasets checked at create time).
      'getChatRequestData',
      // VM-1344: the master update status is a read for every controller (API.md: O C); no controller-wide system read
      // capability exists (system.read is the global controller's only), so its scope decides.
      'getMasterUpdate',
      // VM-2122: the global controller's own chats (O CG): no project controller or run reaches it, and no capability
      // is the global controller's alone for a read of its own sessions, so its scope decides.
      'getControllerChats',
    ]);
    const unmapped = Object.entries(routes as Record<string, { scopes: readonly string[] }>)
      .filter(([, r]) => r.scopes.some((s) => s === 'run' || s === 'controller' || s === 'global_controller'))
      .filter(([op]) => !ROUTE_CAPABILITIES[op as keyof typeof ROUTE_CAPABILITIES] && !scopeOnly.has(op))
      .map(([op]) => op);
    expect(unmapped).toEqual([]);
  });

  it('every catalog capability is enforced somewhere or documented as not enforceable', () => {
    const mapped = new Set(Object.values(ROUTE_CAPABILITIES));
    // Resolved by services and inline handler checks (tasks, inbox, docker actions, git proxy, prompts, node patch and
    // exec: VM-917) rather than by a route.
    const service = new Set([
      // VM-3161: `NarrowRights`.
      'memory.edit_own',
      'inbox.withdraw_own',
      'inbox.owner_task',
      'integrations.ci_own_branch',
      'integrations.ci_check',
      'tasks.unblock',
      'tasks.raise_red_gate',
      'tasks.priority',
      'tasks.depends_on',
      'tasks.start',
      'tasks.review',
      'tasks.verify',
      'tasks.cancel_duplicate',
      'tasks.release',
      'tasks.cancel',
      'tasks.allow_tasks',
      'inbox.read_project',
      'inbox.approve',
      'git.clone',
      'git.fetch',
      'nodes.host_exec',
      'nodes.update',
      'config.write_security',
      'safety.gates_edit',
      // VM-1928: the config service (workflow keys, approval channels) and the route guard (confirmations).
      'config.write_workflow',
      'safety.approval_channels',
      'safety.skip_confirmations',
      'projects.read_other',
      'projects.write_other',
      'integrations.ops_write',
    ]);
    // The rest say why no API check decides them (VM-917), and nothing enforced claims that.
    const unenforced = new Set(CAPABILITIES.filter((c) => c.unenforced).map((c) => c.id));
    expect([...unenforced].filter((id) => mapped.has(id) || service.has(id))).toEqual([]);
    expect([...unenforced].sort()).toEqual([
      'accounts.use',
      'git.commit',
      'git.force',
      'safety.gate_approve',
      'secrets.read_value',
      'secrets.use',
    ]);
    const missing = CAPABILITIES.map((c) => c.id).filter(
      (id) => !mapped.has(id) && !service.has(id) && !unenforced.has(id),
    );
    expect(missing).toEqual([]);
  });
});
