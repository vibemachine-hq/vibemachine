import type { Command } from '../command.js';
import { accountCommands } from './accounts.js';
import { adminCommands } from './admin.js';
import { dbMaintenanceCommands } from './dbmaint.js';
import { artifactCommands } from './artifacts.js';
import { buildCommands } from './builds.js';
import { automationCommands } from './automations.js';
import { scheduleCommands } from './schedules.js';
import { pipelineCommands } from './pipelines.js';
import { laneCommands } from './lanes.js';
import { diagnosisCommands } from './diagnoses.js';
import { permissionCommands } from './permissions.js';
import { projectFileCommands } from './project-files.js';
import { runbookCommands } from './runbooks.js';
import { skillCommands } from './skills.js';
import { browserCommands } from './browsers.js';
import { terminalCommands } from './terminals.js';
import { containerActionCommands, containerCommands } from './containers.js';
import { coreCommands } from './core.js';
import { inboxCommands } from './inbox.js';
import { chatRequestCommands } from './chat-requests.js';
import { knowledgeCommands } from './knowledge.js';
import { integrationCommands } from './integrations.js';
import { forgeCommands } from './forge.js';
import { mcpCommands } from './mcp.js';
import { testDeviceCommands } from './test-device.js';
import { deviceCommands, nodeCommands } from './nodes.js';
import { provisionCommands } from './provisions.js';
import { opsCommands } from './ops.js';
import { waitCommands } from './waits.js';
import { packageCommands } from './packages.js';
import { runCommands } from './runs.js';
import { cycleCommands } from './cycle.js';
import { flakyCommands } from './flaky.js';
import { taskCommands } from './tasks.js';
import { toolCommands } from './tools.js';
import { usageCommands } from './usage.js';
import { systemCommands } from './system.js';
import { doctorCommands } from './doctor.js';
import { testMachineCommands } from './test-machines.js';
import { selfUpdateCommands } from './self-update.js';
import { projectArchiveCommands } from './project-archive.js';
import { projectConfigSyncCommands } from './project-config-sync.js';
import { projectTemplateCommands } from './project-template.js';
import { projectPinCommands } from './project-pins.js';

/** Every CLI command (groups are added by tasks 194–197). */
export const COMMANDS: readonly Command[] = [
  ...coreCommands,
  ...adminCommands,
  ...permissionCommands,
  ...projectArchiveCommands,
  ...projectConfigSyncCommands,
  ...projectTemplateCommands,
  ...projectPinCommands,
  ...dbMaintenanceCommands,
  ...taskCommands,
  ...inboxCommands,
  ...chatRequestCommands,
  ...knowledgeCommands,
  ...opsCommands,
  ...nodeCommands,
  ...deviceCommands,
  ...testDeviceCommands,
  ...provisionCommands,
  ...containerCommands,
  ...containerActionCommands,
  ...runCommands,
  ...cycleCommands,
  ...flakyCommands,
  ...testMachineCommands,
  ...toolCommands,
  ...packageCommands,
  ...mcpCommands,
  ...integrationCommands,
  ...forgeCommands,
  ...artifactCommands,
  ...buildCommands,
  ...automationCommands,
  ...scheduleCommands,
  ...pipelineCommands,
  ...laneCommands,
  ...diagnosisCommands,
  ...projectFileCommands,
  ...runbookCommands,
  ...skillCommands,
  ...browserCommands,
  ...terminalCommands,
  ...usageCommands,
  ...systemCommands,
  ...doctorCommands,
  ...waitCommands,
  ...accountCommands,
  ...selfUpdateCommands,
];
