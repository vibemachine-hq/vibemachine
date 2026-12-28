/**
 * The self-test checks (SPEC §17.37, task VM-121). Every check reads its facts through {@link DoctorDeps}, so each one
 * runs against fakes in tests and against the real master in `DoctorService`; a check whose facts are not available
 * (no database in a local `vibem-master doctor`, no node TLS) is skipped, not failed. A check that throws becomes a
 * `fail` with the error, never an exception out of the run.
 */
import type { Account, DoctorAction, DoctorCheck, DoctorStatus, Node } from '@vibem/shared';
import { nodeDockerState, nodeTakesHostRuns } from '@vibem/shared';
import { plural } from '@vibem/shared/light';
import { MANIFEST_FILE } from '../backups/snapshot.js';

export interface DoctorFs {
  /** Size and free space of the filesystem holding `path`. */
  statfs(path: string): { total_bytes: number; free_bytes: number };
  /** Mode bits and owner of a path, or null when it does not exist. */
  stat(path: string): { mode: number; uid: number } | null;
  /** Files and subdirectories of a directory with their modification times (empty when it does not exist). */
  list(dir: string): { name: string; mtime_ms: number }[];
  /** A text file's content, or null when it cannot be read. */
  read(path: string): string | null;
}

export interface DoctorDeps {
  now: () => number;
  /** The master's version (`VERSION`). */
  version: string;
  /** The master data dir (`VIBEM_DATA_DIR`); null skips the file checks. */
  dataDir: string | null;
  /** The backup directory (config `backups.path`, task VM-6); default `<data dir>/backups`. */
  backupsDir?: () => string;
  /**
   * Hours between scheduled backups (config `backups.interval_hours`, null = off) and the owner's setup time (null
   * before setup): a master younger than its first backup interval has no backup to miss yet (VM-1854).
   */
  backupSchedule?: () => { interval_hours: number | null; setup_at: string | null };
  /** The database file (`VIBEM_DB_PATH`, default `<data dir>/vibemachine.db`; null for an in-memory database). */
  dbPath?: string | null;
  fs?: DoctorFs;
  /** Uid the master runs as (data dir ownership). */
  uid?: number | null;
  /** SQLite `PRAGMA quick_check` result and migration counts. */
  db?: {
    integrity(): string | Promise<string>;
    migrations(): { applied: number; known: number; pending: string[]; unknown: number };
  };
  nodes?: () => Node[];
  /** Node clock minus master clock in ms from the last heartbeat (null: the node does not report its clock). */
  clockSkew?: (node: Node) => number | null;
  /** Internal TLS certificates with their expiry. */
  certs?: () => { name: string; not_after: string }[];
  accounts?: () => Account[];
  /** Whether a vault secret exists (an account's credential, VM-1247); absent = not checked. */
  secretExists?: (name: string) => boolean;
  /** Connection test of each configured git provider. */
  gitProviders?: () => Promise<{ name: string; ok: boolean; error?: string | undefined }[]>;
  /** Events each durable outbox consumer is behind. */
  outboxLag?: () => Record<string, number>;
  /** Resolves a random preview name under the preview suffix (`off` = path mode, nothing to check). */
  previewDns?: () => Promise<{ off: boolean; ok: boolean; host: string | null; message: string }>;
  /** The node's last tool preinstall pass (null before the first): tools that failed to install. */
  toolPreinstall?: (
    node: Node,
  ) => { finished_at: string; ok: number; failed: { name: string; error: string }[] } | null;
  /** Automations whose last executions failed. */
  automationFailures?: () => { name: string; failures: number; last_error: string | null }[];
  /** The master's job queue (VM-164): runnable queued jobs with their age, and how many run now. */
  jobQueue?: () => { queued: { id: string; kind: string; age_ms: number }[]; running: number };
}

type Result = Omit<DoctorCheck, 'scope' | 'node_id' | 'node_name'> &
  Partial<Pick<DoctorCheck, 'scope' | 'node_id' | 'node_name'>>;

export interface DoctorCheckDef {
  id: string;
  title: string;
  /** Results of the check; empty when its facts are not available here. */
  run(deps: DoctorDeps): Result[] | Promise<Result[]>;
}

const GB = 1024 ** 3;
const DAY = 86_400_000;
const HOUR = 3_600_000;

/** Free space below which the data disk warns / fails (fraction of the filesystem, and absolute). */
export const DISK_WARN = { fraction: 0.15, bytes: 5 * GB };
export const DISK_FAIL = { fraction: 0.05, bytes: 1 * GB };
/** Certificates warn this long before they expire. */
export const CERT_WARN_DAYS = 30;
/** Node clock skew that warns / fails (ms). */
export const SKEW_WARN_MS = 5_000;
export const SKEW_FAIL_MS = 60_000;
/** Newest backup older than this warns. */
export const BACKUP_MAX_AGE_DAYS = 7;
/** Runnable queued master jobs older than this with none running fail the jobs check; older than the second warn. */
export const JOB_STUCK_MINUTES = 10;
export const JOB_SLOW_MINUTES = 60;
/** Outbox lag (events) that warns / fails. */
export const OUTBOX_WARN = 1_000;
export const OUTBOX_FAIL = 10_000;

const ok = (id: string, title: string, detail: string, extra: Partial<Result> = {}): Result => ({
  id,
  title,
  status: 'ok',
  detail,
  fix: null,
  ...extra,
});
const bad = (
  status: Exclude<DoctorStatus, 'ok'>,
  id: string,
  title: string,
  detail: string,
  fix: string,
  extra: Partial<Result> = {},
): Result => ({ id, title, status, detail, fix, ...extra });

/**
 * The fix as an action (VM-2820). Every fix text that names a `vibem` command carries one, so the web UI does it with a
 * button (`fix-actions.test.ts` fails otherwise). Fixes without one happen where VibeMachine cannot act: on the machine
 * itself (`systemctl`, `docker logs`, `chown`, `timedatectl`, a restart of the master) or with `vibem-master`, which is
 * for a master that is down. An expected exception is listed with its reason in that test.
 */
type ActionOf<K extends DoctorAction['kind']> = Extract<DoctorAction, { kind: K }>;
const act = <K extends DoctorAction['kind']>(
  kind: K,
  params: ActionOf<K>['params'],
  text: string | null = null,
  command: string | null = null,
): { action: DoctorAction } => ({ action: { kind, params, text, command } as DoctorAction });
const open = (page: ActionOf<'open'>['params']['page'], node_id: string | null = null) =>
  act('open', { page, node_id });

const gib = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;
const ago = (ms: number) => {
  const h = ms / 3_600_000;
  return h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A readable UTC day for details ('29 Nov 2036'), not a raw ISO timestamp (VM-735); unparsable input stays as is. */
export const day = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

const DB_TITLE = 'Database and migrations';
const db: DoctorCheckDef = {
  id: 'db',
  title: DB_TITLE,
  run: async ({ db }) => {
    if (!db) return [];
    const integrity = await db.integrity();
    if (integrity !== 'ok') {
      return [
        bad(
          'fail',
          'db',
          DB_TITLE,
          `SQLite integrity check: ${integrity.slice(0, 300)}`,
          'Stop the master and restore the newest backup (`vibem-master restore <data dir>/backups/vibem-backup-… --force`; ' +
            'database copies taken before migrations are there too), or salvage it with `sqlite3 vibemachine.db ".recover"`.',
        ),
      ];
    }
    const m = db.migrations();
    if (m.pending.length > 0) {
      const names = m.pending.slice(0, 5).join(', ') + (m.pending.length > 5 ? ', …' : '');
      return [
        bad(
          'fail',
          'db',
          DB_TITLE,
          `${m.pending.length} of ${m.known} migrations not applied (${names})`,
          'Restart the master: it applies pending migrations at start (a backup is written first). Check its log if it fails.',
        ),
      ];
    }
    if (m.unknown > 0) {
      return [
        bad(
          'warn',
          'db',
          DB_TITLE,
          `the database has ${m.unknown} migration${m.unknown === 1 ? '' : 's'} this version does not know (a newer version ran on it)`,
          'Run the newest VibeMachine version on this data dir, or restore the backup made before the upgrade.',
        ),
      ];
    }
    return [ok('db', DB_TITLE, `integrity ok, ${m.applied} migrations applied`)];
  },
};

const disk: DoctorCheckDef = {
  id: 'disk',
  title: 'Disk space of the data dir',
  run: ({ dataDir, fs }) => {
    if (!dataDir || !fs) return [];
    const { total_bytes, free_bytes } = fs.statfs(dataDir);
    const fraction = total_bytes > 0 ? free_bytes / total_bytes : 0;
    const detail = `${gib(free_bytes)} free of ${gib(total_bytes)} (${Math.round(fraction * 100)}%) at ${dataDir}`;
    const fix =
      'Free space on that disk: node page › Resources › Free disk space (or `vibem node gc <node>`) removes old images ' +
      'and caches, archive finished projects, ' +
      'delete old backups in <data dir>/backups — or move the data dir to a larger disk.';
    const free = act(
      'free_disk',
      {},
      'Free space on that disk: remove old images and caches of the node on it, archive finished projects, delete old ' +
        'backups — or move the data dir to a larger disk.',
      'vibem node gc <node> --apply',
    );
    if (fraction < DISK_FAIL.fraction || free_bytes < DISK_FAIL.bytes)
      return [bad('fail', 'disk', disk.title, detail, fix, free)];
    if (fraction < DISK_WARN.fraction || free_bytes < DISK_WARN.bytes)
      return [bad('warn', 'disk', disk.title, detail, fix, free)];
    return [ok('disk', disk.title, detail)];
  },
};

/** Whether the backup directory holds the database (a manifest without one: chosen parts only, VM-1530). */
function holdsDatabase(fs: DoctorFs, path: string): boolean {
  try {
    return !!(JSON.parse(fs.read(`${path}/${MANIFEST_FILE}`) ?? 'null') as { db?: unknown } | null)?.db;
  } catch {
    return false;
  }
}

const backups: DoctorCheckDef = {
  id: 'backups',
  title: 'Backups',
  run: ({ dataDir, backupsDir, backupSchedule, fs, now }) => {
    if (!dataDir || !fs) return [];
    const dir = backupsDir?.() ?? `${dataDir}/backups`;
    // Backups (task VM-6) and the database copies taken before migrations; only what holds the database counts, a
    // master cannot be restored from the rest (VM-2384).
    const found = fs.list(dir).filter((f) => /\.(db|sqlite3?)$/.test(f.name) || /^vibem-backup-[0-9TZ]+$/.test(f.name));
    const files = found.filter((f) => !f.name.startsWith('vibem-backup-') || holdsDatabase(fs, `${dir}/${f.name}`));
    const without = found.length - files.length;
    const none = without
      ? `no backup with the database in ${dir} yet (${without} without it)`
      : `no backup in ${dir} yet`;
    const fix =
      'Take one now with `vibem backup` (or `vibem-master backup` in the master container); scheduled backups follow ' +
      'config `backups.interval_hours`. Keep a copy off the data disk (`backups.path`).';
    const take = act(
      'backup',
      {},
      'Take a backup now. Scheduled ones follow the backup interval in Settings → Updates; keep a copy off the data disk.',
      'vibem backup',
    );
    if (!files.length) {
      // A new master (VM-1854): fine until its first scheduled backup is due, not a warning on day one.
      const schedule = backupSchedule?.();
      const hours = schedule?.interval_hours ?? null;
      const since = schedule ? (schedule.setup_at ? Date.parse(schedule.setup_at) : now()) : null;
      if (hours !== null && since !== null && now() - since < hours * HOUR)
        return [ok('backups', backups.title, `${none}; the first scheduled one is due within ${hours} h`)];
      return [bad('warn', 'backups', backups.title, none, fix, take)];
    }
    const newest = files.reduce((a, b) => (b.mtime_ms > a.mtime_ms ? b : a));
    const age = now() - newest.mtime_ms;
    const detail = `newest backup ${newest.name}, ${ago(age)} old (${files.length} in total${without ? `, ${without} more without the database` : ''})`;
    if (age > BACKUP_MAX_AGE_DAYS * DAY) return [bad('warn', 'backups', backups.title, detail, fix, take)];
    return [ok('backups', backups.title, detail)];
  },
};

const permissions: DoctorCheckDef = {
  id: 'permissions',
  title: 'Data dir permissions',
  run: ({ dataDir, dbPath, fs, uid }) => {
    if (!dataDir || !fs) return [];
    const problems: string[] = [];
    let worst: DoctorStatus = 'ok';
    const paths = [
      dataDir,
      ...(dbPath ? [dbPath] : []),
      ...['secrets', 'tls', 'backups'].map((d) => `${dataDir}/${d}`),
    ];
    for (const path of paths) {
      const st = fs.stat(path);
      if (!st) {
        if (path === dataDir) {
          problems.push(`${path} does not exist`);
          worst = 'fail';
        }
        continue;
      }
      if (uid != null && st.uid !== uid) {
        problems.push(`${path} is owned by uid ${st.uid}, the master runs as ${uid}`);
        worst = 'fail';
      }
      if (st.mode & 0o007) {
        problems.push(`${path} is accessible to everyone (mode ${(st.mode & 0o777).toString(8)})`);
        worst = 'fail';
      } else if (st.mode & 0o070 && path !== dataDir) {
        problems.push(`${path} is accessible to its group (mode ${(st.mode & 0o777).toString(8)})`);
        if (worst === 'ok') worst = 'warn';
      }
    }
    if (worst === 'ok') return [ok('permissions', permissions.title, `${dataDir} is private to the master`)];
    return [
      bad(
        worst,
        'permissions',
        permissions.title,
        problems.join('; '),
        `As root: \`chown -R <master user> ${dataDir} && chmod -R go-rwx ${dataDir}\`.`,
      ),
    ];
  },
};

/**
 * The `node.connection` result of a node from its current status (shared with `DoctorService.state()`, which applies
 * it to the stored report so Diagnostics shows what the Nodes pages show, task VM-352).
 */
export function nodeConnection(
  n: Pick<Node, 'id' | 'name' | 'status' | 'last_heartbeat' | 'cordon_reason'>,
  at: Partial<Result> = { scope: 'node', node_id: n.id, node_name: n.name },
): Result {
  if (n.status === 'unreachable') {
    return bad(
      'fail',
      'node.connection',
      'Node connection',
      `${n.name} is unreachable (last heartbeat ${n.last_heartbeat?.at ?? 'never'})`,
      `Check the machine is on and the node service runs (\`docker logs vibem-node\` on it); it reconnects by itself. Remove it with \`vibem node rm ${n.name}\` if it is gone for good.`,
      {
        ...at,
        ...act(
          'remove_node',
          { node_id: n.id },
          'Check the machine is on and the node service runs (`docker logs vibem-node` on it); it reconnects by itself. Remove the node only if it is gone for good.',
          `vibem node rm ${n.name}`,
        ),
      },
    );
  }
  // Uncordoning an incompatible node does not help: it is lifted once the node runs a compatible version (VM-450).
  if (n.status === 'cordoned' && n.cordon_reason === 'protocol_mismatch') {
    return bad(
      'warn',
      'node.connection',
      'Node connection',
      `${n.name} is cordoned: its version does not match this master (takes no new runs)`,
      `Update the node (node page → System); it is uncordoned once it reconnects with a compatible version.`,
      { ...at, ...open('node_update', n.id) },
    );
  }
  if (n.status === 'cordoned') {
    return bad(
      'warn',
      'node.connection',
      'Node connection',
      `${n.name} is cordoned (takes no new runs)`,
      `Uncordon it when it should work again: \`vibem node uncordon ${n.name}\`.`,
      {
        ...at,
        ...act(
          'uncordon',
          { node_id: n.id },
          'Uncordon it when it should work again.',
          `vibem node uncordon ${n.name}`,
        ),
      },
    );
  }
  return ok('node.connection', 'Node connection', `${n.name} is ${n.status}`, at);
}

/**
 * The `node.runtime` result of a node from its last heartbeat (SPEC §17.37 "container runtime", task VM-30): the node
 * reports `docker_ok` per heartbeat; null when it does not say or is offline. Shared with `DoctorService.state()`,
 * which applies it to the stored report so the node page never shows a stale "Docker is running" (task VM-605). A node
 * without Docker that takes host runs is ok (VM-2705).
 */
export function nodeRuntime(
  n: Pick<Node, 'id' | 'name' | 'status' | 'last_heartbeat' | 'settings'>,
  at: Partial<Result> = { scope: 'node', node_id: n.id, node_name: n.name },
): Result | null {
  const docker = n.status === 'unreachable' ? 'unknown' : nodeDockerState(n);
  if (docker === 'host_only') {
    return ok('node.runtime', 'Container runtime', `${n.name} has no Docker: its runs use the host runtime`, at);
  }
  if (docker === 'down') {
    return bad(
      'fail',
      'node.runtime',
      'Container runtime',
      `Docker on ${n.name} is not running (${nodeTakesHostRuns(n) ? 'container runs' : 'runs'} cannot start there)`,
      `Start Docker on the machine: \`systemctl restart docker\` (logs: \`journalctl -u docker -n 100\`), or Diagnose with controller.`,
      at,
    );
  }
  return docker === 'ok' ? ok('node.runtime', 'Container runtime', `Docker on ${n.name} is running`, at) : null;
}

const nodes: DoctorCheckDef = {
  id: 'node',
  title: 'Nodes',
  run: ({ nodes, clockSkew, version }) => {
    if (!nodes) return [];
    const out: Result[] = [];
    for (const n of nodes()) {
      const at = { scope: 'node' as const, node_id: n.id, node_name: n.name };
      out.push(nodeConnection(n, at));
      if (n.vibem_version && n.vibem_version !== version) {
        out.push(
          bad(
            'warn',
            'node.version',
            'Node version',
            `${n.name} runs ${n.vibem_version}, the master ${version}`,
            `Update the node (node page → Update, or redeploy its container with the master's image).`,
            { ...at, ...open('node_update', n.id) },
          ),
        );
      } else if (n.vibem_version) {
        out.push(ok('node.version', 'Node version', `${n.name} runs ${n.vibem_version}`, at));
      }
      const runtime = nodeRuntime(n, at);
      if (runtime) out.push(runtime);
      const skew = n.status === 'unreachable' ? null : (clockSkew?.(n) ?? null);
      if (skew !== null) {
        const detail = `${n.name}'s clock is ${(Math.abs(skew) / 1000).toFixed(1)} s ${skew > 0 ? 'ahead of' : 'behind'} the master`;
        const fix = 'Enable time sync on the machine: `timedatectl set-ntp true` (systemd-timesyncd or chrony).';
        if (Math.abs(skew) >= SKEW_FAIL_MS) out.push(bad('fail', 'node.clock', 'Node clock', detail, fix, at));
        else if (Math.abs(skew) >= SKEW_WARN_MS) out.push(bad('warn', 'node.clock', 'Node clock', detail, fix, at));
        else out.push(ok('node.clock', 'Node clock', detail, at));
      }
    }
    return out;
  },
};

const tls: DoctorCheckDef = {
  id: 'tls',
  title: 'Internal TLS certificates',
  run: ({ certs, now }) => {
    if (!certs) return [];
    return certs().map((c) => {
      const left = Date.parse(c.not_after) - now();
      const id = `tls.${c.name}`;
      const title = `TLS certificate: ${c.name}`;
      const fix =
        c.name === 'server'
          ? 'Restart the master: it re-issues its server certificate from the internal CA when it expires soon.'
          : 'The internal CA must be replaced: move <data dir>/tls aside, restart the master and re-join every node (`vibem node token create`).';
      const rejoin =
        c.name === 'server'
          ? {}
          : act(
              'add_node',
              {},
              'The internal CA must be replaced: move <data dir>/tls aside, restart the master, then join every node again with a new token.',
              'vibem node token create',
            );
      if (left <= 0) return bad('fail', id, title, `expired on ${day(c.not_after)}`, fix, rejoin);
      if (left < CERT_WARN_DAYS * DAY)
        return bad('warn', id, title, `expires in ${ago(left)} (${day(c.not_after)})`, fix, rejoin);
      return ok(id, title, `valid until ${day(c.not_after)}`);
    });
  },
};

/**
 * When something last proved the account's login (VM-2208): a session, a key check or the login check every 6 h set
 * `checked_at` (vault credential) or a node's `last_ok_at`. The owner's Check login (VM-2209) proves it at once.
 */
function proof(a: Account, now: number): { text: string } & Pick<Result, 'action'> {
  const times = [
    a.checked_at,
    a.provider_limits?.updated_at,
    ...Object.values(a.node_states ?? {}).flatMap((s) => [s.last_ok_at, s.last_login_at]),
  ]
    .map((t) => (t ? Date.parse(t) : NaN))
    .filter((t) => Number.isFinite(t));
  if (!times.length) {
    return {
      text: 'login not proven yet (a login check runs every 6 h)',
      ...act(
        'check_login',
        { account_id: a.id },
        'Check the login now; it spends no limits.',
        `vibem account check ${a.name}`,
      ),
    };
  }
  const age = Math.max(0, now - Math.max(...times));
  return { text: `login proven ${age < HOUR ? 'within the hour' : `${ago(age)} ago`}` };
}

const accounts: DoctorCheckDef = {
  id: 'account',
  title: 'Provider accounts',
  run: ({ accounts, secretExists, nodes, now }) => {
    if (!accounts) return [];
    const nodeName = (id: string) => nodes?.().find((n) => n.id === id)?.name ?? id;
    return accounts().map((a) => {
      const id = `account.${a.id}`;
      const title = `Account ${a.name} (${a.provider})`;
      if (a.state === 'invalid') {
        return bad(
          'fail',
          id,
          title,
          `${a.name} is invalid (its login no longer works)`,
          `Log in again: Integrations → AI → ${a.name} → Log in (or \`vibem account login ${a.name}\`).`,
          a.secret
            ? act(
                'replace_credential',
                { account_id: a.id },
                'Log in again: a new login or token replaces the stored credential.',
                `vibem account login ${a.name}`,
              )
            : act(
                'login',
                { account_id: a.id, node_id: a.nodes.length === 1 ? a.nodes[0]! : null },
                'Log in again on the machine that runs it.',
                `vibem account login ${a.name}`,
              ),
        );
      }
      // A vault credential that is gone (VM-1247): runs that use it fail at the session env. Node logins still work.
      if (a.secret && secretExists && !secretExists(a.secret)) {
        const fix =
          `Store the credential again: Integrations → AI → ${a.name} → Re-login, or \`vibem secret set ${a.secret}\`` +
          ` (or point the account at another secret: \`vibem account set ${a.name} --secret <NAME>\`).`;
        const store = act(
          'replace_credential',
          { account_id: a.id },
          'Store the credential again.',
          `vibem secret set ${a.secret}`,
        );
        return a.nodes.length
          ? bad(
              'warn',
              id,
              title,
              `vault secret ${a.secret} not found: ${a.name} works only on the ${a.nodes.length} node(s) it is logged in on`,
              fix,
              store,
            )
          : bad('fail', id, title, `vault secret ${a.secret} not found: runs on ${a.name} fail`, fix, store);
      }
      // A node login the provider refused (a run or the login check, VM-2208): runs skip it on that node.
      const refused = a.nodes.filter((n) => a.node_states?.[n]?.state === 'invalid');
      if (refused.length) {
        const names = refused.map(nodeName).join(', ');
        const reason = a.node_states?.[refused[0]!]?.reason;
        const fix =
          `Log in again on ${refused.length === 1 ? 'that node' : 'those nodes'}: \`vibem account login ${a.name} --node ` +
          `${nodeName(refused[0]!)}\`, then \`vibem account set ${a.name} --state ok --node ${nodeName(refused[0]!)}\`.`;
        const login = act(
          'login',
          { account_id: a.id, node_id: refused[0]! },
          `Log in again on ${names}.`,
          `vibem account login ${a.name} --node ${nodeName(refused[0]!)}`,
        );
        const detail = `${a.name}'s login was refused on ${names}${reason ? ` (${reason.slice(0, 200)})` : ''}`;
        return !a.secret && refused.length === a.nodes.length
          ? bad('fail', id, title, `${detail}: no node can run it`, fix, login)
          : bad('warn', id, title, `${detail}: runs use it elsewhere`, fix, login);
      }
      // A vault credential (setup token, API key; task 41) works on every node; only node-local logins need one (VM-211).
      if (!a.secret && !a.nodes.length) {
        return bad(
          'warn',
          id,
          title,
          `${a.name} is logged in on no node`,
          `Log it in on a node: \`vibem account login ${a.name} --node <node>\`.`,
          act(
            'login',
            { account_id: a.id, node_id: null },
            'Log it in on a node.',
            `vibem account login ${a.name} --node <node>`,
          ),
        );
      }
      if (a.state === 'exhausted') {
        return bad(
          'warn',
          id,
          title,
          `${a.name} has used up its limits${a.limited_until ? ` until ${a.limited_until}` : ''}`,
          'Wait for the reset, or add another account for this provider.',
        );
      }
      // A vault credential on no node is fine: say so instead of 'logged in on 0 nodes', which read like a problem (VM-735).
      const where = a.nodes.length
        ? `logged in on ${a.nodes.length} node${a.nodes.length === 1 ? '' : 's'}${a.secret ? ', vault credential for the others' : ''}`
        : 'vault credential, usable on every node';
      const proven = proof(a, now());
      return ok(
        id,
        title,
        `${a.enabled === false ? 'switched off, ' : ''}${a.state}, ${where}, ${proven.text}`,
        proven.action ? { action: proven.action } : {},
      );
    });
  },
};

const git: DoctorCheckDef = {
  id: 'git',
  title: 'Git providers',
  run: async ({ gitProviders }) => {
    if (!gitProviders) return [];
    return (await gitProviders()).map((p) =>
      p.ok
        ? ok(`git.${p.name}`, `Git provider ${p.name}`, 'connection ok')
        : bad(
            'fail',
            `git.${p.name}`,
            `Git provider ${p.name}`,
            `connection failed: ${(p.error ?? 'unknown error').slice(0, 300)}`,
            'Check the provider is up and its token is valid: Settings → Git → Test connection; replace the token in the vault if it was revoked.',
            open('git'),
          ),
    );
  },
};

const outbox: DoctorCheckDef = {
  id: 'outbox',
  title: 'Event outbox lag',
  run: ({ outboxLag }) => {
    if (!outboxLag) return [];
    const lag = outboxLag();
    const worst = Object.entries(lag).reduce<[string, number]>((a, b) => (b[1] > a[1] ? b : a), ['', 0]);
    if (!Object.keys(lag).length) return [ok('outbox', outbox.title, 'no durable consumers')];
    // Nothing behind reads 'no lag', not 'largest lag: — 0 events behind' (VM-415).
    const detail = worst[1] > 0 ? `largest lag: ${worst[0]} ${plural(worst[1], 'event')} behind` : 'no lag';
    const fix =
      'A consumer (push, Telegram, automations) is stuck or failing: check the master log for its errors; it catches up by itself once the cause is fixed.';
    if (worst[1] >= OUTBOX_FAIL) return [bad('fail', 'outbox', outbox.title, detail, fix)];
    if (worst[1] >= OUTBOX_WARN) return [bad('warn', 'outbox', outbox.title, detail, fix)];
    return [ok('outbox', outbox.title, detail)];
  },
};

const automations: DoctorCheckDef = {
  id: 'automations',
  title: 'Automations',
  run: ({ automationFailures }) => {
    if (!automationFailures) return [];
    const failing = automationFailures().filter((a) => a.failures > 0);
    if (!failing.length) return [ok('automations', automations.title, 'no failing automations')];
    return [
      bad(
        'warn',
        'automations',
        automations.title,
        failing
          .map(
            (a) =>
              `${a.name}: ${a.failures} failure${a.failures === 1 ? '' : 's'}${a.last_error ? ` (${a.last_error.slice(0, 120)})` : ''}`,
          )
          .join('; '),
        'Open the automation (Settings → Automations), read its last executions and fix or disable it.',
        open('automations'),
      ),
    ];
  },
};

const jobs: DoctorCheckDef = {
  id: 'jobs',
  title: 'Job queue',
  run: ({ jobQueue }) => {
    if (!jobQueue) return [];
    const { queued, running } = jobQueue();
    if (!queued.length) return [ok('jobs', jobs.title, `nothing waiting, ${running} running`)];
    const oldest = queued.reduce((a, b) => (b.age_ms > a.age_ms ? b : a));
    const minutes = Math.round(oldest.age_ms / 60_000);
    const detail = `${queued.length} queued, the oldest (${oldest.kind} ${oldest.id}) for ${minutes} min; ${running} running`;
    if (running === 0 && oldest.age_ms >= JOB_STUCK_MINUTES * 60_000) {
      return [
        bad(
          'fail',
          'jobs',
          jobs.title,
          detail,
          'Queued jobs do not start: the job runner is stuck. Check the master log for job errors and restart the master if it persists (`vibem job ls --status queued`).',
          act(
            'open',
            { page: 'jobs_queued', node_id: null },
            'Queued jobs do not start: the job runner is stuck. Check the master log for job errors and restart the master if it persists.',
            'vibem job ls --status queued',
          ),
        ),
      ];
    }
    if (oldest.age_ms >= JOB_SLOW_MINUTES * 60_000) {
      return [
        bad(
          'warn',
          'jobs',
          jobs.title,
          detail,
          'Long jobs hold the queue: see `vibem job ls --status running`; cancel one that hangs (`vibem job cancel <id>`).',
          act(
            'open',
            { page: 'jobs_running', node_id: null },
            'Long jobs hold the queue: open the running ones and cancel one that hangs.',
            'vibem job ls --status running',
          ),
        ),
      ];
    }
    return [ok('jobs', jobs.title, detail)];
  },
};

const preview: DoctorCheckDef = {
  id: 'preview_dns',
  title: 'Preview DNS',
  run: async ({ previewDns }) => {
    if (!previewDns) return [];
    const r = await previewDns();
    if (r.off)
      return [ok('preview_dns', preview.title, 'preview origins are off: previews use the sandboxed path mode')];
    if (r.ok) return [ok('preview_dns', preview.title, r.message)];
    return [
      bad(
        'warn',
        'preview_dns',
        preview.title,
        r.message,
        'Previews of runs on their own origin need a wildcard DNS name pointing at the master: Settings → Preview DNS → Check DNS (docs/PREVIEW-DNS.md), or set it to off.',
        open('preview_dns'),
      ),
    ];
  },
};

const tools: DoctorCheckDef = {
  id: 'node.tools',
  title: 'Node tools',
  run: ({ nodes, toolPreinstall }) => {
    if (!nodes || !toolPreinstall) return [];
    const out: Result[] = [];
    for (const n of nodes()) {
      const last = toolPreinstall(n);
      if (!last) continue;
      const at = { scope: 'node' as const, node_id: n.id, node_name: n.name };
      if (!last.failed.length) {
        out.push(ok('node.tools', tools.title, `${last.ok} preinstalled tools in place (${last.finished_at})`, at));
        continue;
      }
      out.push(
        bad(
          'warn',
          'node.tools',
          tools.title,
          `${last.failed.length} tool${last.failed.length === 1 ? '' : 's'} from the preinstall list failed on ${n.name}: ` +
            last.failed.map((f) => `${f.name} (${f.error.slice(0, 120)})`).join('; '),
          `Retry on the node page (Tools → Install), or take the tool off this node's list (config \`tools.exclude.${n.name}\`).`,
          { ...at, ...open('node_tools', n.id) },
        ),
      );
    }
    return out;
  },
};

/** Every check, in report order. */
export const DOCTOR_CHECKS: readonly DoctorCheckDef[] = [
  db,
  disk,
  backups,
  permissions,
  nodes,
  tools,
  tls,
  accounts,
  git,
  preview,
  outbox,
  automations,
  jobs,
];

/** Runs the checks; a throwing check becomes a `fail` with its error. */
export async function runChecks(
  deps: DoctorDeps,
  checks: readonly DoctorCheckDef[] = DOCTOR_CHECKS,
): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  for (const c of checks) {
    let results: Result[];
    try {
      results = await c.run(deps);
    } catch (err) {
      results = [
        bad(
          'fail',
          c.id,
          c.title,
          `the check failed: ${(err as Error).message ?? String(err)}`.slice(0, 400),
          'See the master log; re-run the self-test after fixing the cause.',
        ),
      ];
    }
    for (const r of results) out.push({ scope: 'master', node_id: null, node_name: null, ...r });
  }
  return out;
}
