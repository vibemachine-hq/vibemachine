import type { Command } from '../command.js';
import { adminCommands } from './admin.js';
import { coreCommands } from './core.js';
import { taskCommands } from './tasks.js';

/** Every CLI command (groups are added by tasks 194–197). */
export const COMMANDS: readonly Command[] = [...coreCommands, ...adminCommands, ...taskCommands];
