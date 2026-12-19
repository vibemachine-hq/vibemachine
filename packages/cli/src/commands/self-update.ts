// `vibem self-update` (task VM-583, SPEC §3.4): updates a native install from a release bundle, with a rollback when the
// new release does not become healthy. The flow lives in ../self-update.ts; this module only parses the options.
import { UsageError, type Command } from '../command.js';
import {
  DEFAULT_HEALTH_TIMEOUT_S,
  DEFAULT_INSTALL_CONF,
  processSystem,
  selfUpdate,
  SelfUpdateError,
  type SelfUpdateSystem,
} from '../self-update.js';

/** Tests replace the machine. */
export const selfUpdateHooks: { system?: () => Promise<SelfUpdateSystem> } = {};

export const selfUpdateCommands: readonly Command[] = [
  {
    path: ['self-update'],
    summary: 'update a native install from a release bundle: checksum, switch, restart, rollback when unhealthy (root)',
    options: {
      to: {
        type: 'string',
        value: '<bundle url|file>',
        description:
          'the release bundle (vibemachine-<version>-linux|darwin-<arch>.tar.gz), an http(s) URL or a file; default: a ' +
          'bundle the master serves (Linux only: macOS gives --to)',
      },
      version: {
        type: 'string',
        value: '<version>',
        description:
          "without --to: this version of the master's bundles (default: node = the master's build, else the newest; master = the newest)",
      },
      sha256: {
        type: 'string',
        value: '<hex>',
        description: 'expected sha256 of the bundle (default: the .sha256 file next to it)',
      },
      force: { type: 'boolean', description: 'install even when the bundle carries the running version' },
      'no-restart': {
        type: 'boolean',
        description: 'only install the release (current link, units, commands); no restart, health check or rollback',
      },
      'no-backup': { type: 'boolean', description: 'skip the master backup taken before the switch' },
      'health-timeout': {
        type: 'string',
        value: '<s>',
        description: `seconds to wait for the services to become healthy (default ${DEFAULT_HEALTH_TIMEOUT_S})`,
      },
    },
    details: () => [
      'Paths come from $VIBEM_INSTALL_CONF (default /etc/vibemachine/install.conf, written by install.sh).',
      'Without --to the bundle comes from the master: a master machine reads its bundle directory',
      '(VIBEM_NATIVE_BUNDLE_DIR, default <data>/master/bundles), a node asks its master with the node token of node.json.',
      'Exit 0: updated, installed or already up to date; 1: rolled back or failed (nothing changed when it fails',
      'before the switch). The previous release stays in /opt/vibemachine/previous; masters are backed up first.',
      'macOS (launchd): LaunchDaemons update as root, a LaunchAgent install as its user without sudo; the services',
      'restart with launchctl kickstart -k.',
    ],
    async run(ctx) {
      const to = ctx.str('to');
      const version = ctx.str('version');
      if (to !== undefined && version !== undefined) {
        throw new UsageError(
          "--version picks among the master's bundles: give --to or --version, not both",
          ctx.command,
        );
      }
      const healthTimeoutS = ctx.int('health-timeout', { min: 5, max: 3600 });
      const sha256 = ctx.str('sha256');
      const sys = await (selfUpdateHooks.system ?? processSystem)();
      const log = (l: string) => ctx.io.err(`self-update: ${l}`);
      let result;
      try {
        result = await selfUpdate(
          {
            confPath: ctx.io.env.VIBEM_INSTALL_CONF || DEFAULT_INSTALL_CONF,
            ...(to !== undefined ? { to } : {}),
            ...(version !== undefined ? { version } : {}),
            ...(sha256 !== undefined ? { sha256 } : {}),
            force: ctx.flag('force'),
            noRestart: ctx.flag('no-restart'),
            noBackup: ctx.flag('no-backup'),
            ...(healthTimeoutS !== undefined ? { healthTimeoutS } : {}),
          },
          sys,
          log,
        );
      } catch (err) {
        if (err instanceof SelfUpdateError) {
          ctx.io.err(`vibem: self-update: ${err.message}`);
          return 1;
        }
        throw err;
      }
      ctx.print(result, () => [
        [result.status, `${result.from} → ${result.to}`, result.backup && `backup ${result.backup}`]
          .filter(Boolean)
          .join('  '),
      ]);
      return result.status === 'rolled_back' || result.status === 'rollback_failed' ? 1 : 0;
    },
  },
];
