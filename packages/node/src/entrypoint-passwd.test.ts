// The image entrypoint's passwd entry for a uid the image does not know (task VM-1325): compose runs the master as the
// host user (VIBEM_UID), and OpenSSH's ssh refuses to start without an entry ("No user exists for uid 1001").
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ENTRYPOINT = join(import.meta.dirname, '..', '..', '..', 'images', 'vibemachine', 'entrypoint.sh');
const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;
let dir: string;
let passwd: string;
let group: string;
let data: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-passwd-'));
  passwd = join(dir, 'passwd');
  group = join(dir, 'group');
  data = join(dir, 'data');
  mkdirSync(data);
  writeFileSync(passwd, 'root:x:0:0:root:/root:/bin/bash\n');
  writeFileSync(group, 'root:x:0:\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** HOME and USER as the entrypoint hands them to the command. */
function start(env: Record<string, string> = {}): { home: string; user: string } {
  const out = execFileSync('sh', [ENTRYPOINT, 'sh', '-c', 'printf "%s|%s" "$HOME" "${USER:-}"'], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      VIBEM_PASSWD_FILE: passwd,
      VIBEM_GROUP_FILE: group,
      VIBEM_DATA_DIR: data,
      HOME: '/',
      VIBEM_CGROUP_ROOT: dir,
      ...env,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [home = '', user = ''] = out.split('|');
  return { home, user };
}

describe.skipIf(uid === 0)('entrypoint passwd entry (VM-1325)', () => {
  it('adds a vibem entry and group for an unknown uid, with the data dir as HOME', () => {
    expect(start()).toMatchObject({ home: data, user: 'vibem' });
    expect(readFileSync(passwd, 'utf8')).toContain(`\nvibem:x:${uid}:${gid}:VibeMachine:${data}:/bin/sh\n`);
    expect(readFileSync(group, 'utf8')).toContain(`\nvibem:x:${gid}:\n`);
    // A restart finds the entry and adds nothing.
    start();
    expect(readFileSync(passwd, 'utf8').split(`:${uid}:`).length).toBe(2);
  });

  it('keeps a writable HOME, an existing group and takes another name when vibem is taken', () => {
    writeFileSync(passwd, `root:x:0:0:root:/root:/bin/bash\nvibem:x:${uid + 1}:0::/:/bin/sh\n`);
    writeFileSync(group, `root:x:0:\nhost:x:${gid}:\n`);
    expect(start({ HOME: dir })).toMatchObject({ home: dir, user: `vibem-${uid}` });
    expect(readFileSync(passwd, 'utf8')).toContain(`\nvibem-${uid}:x:${uid}:${gid}:VibeMachine:${dir}:/bin/sh\n`);
    expect(readFileSync(group, 'utf8')).toBe(`root:x:0:\nhost:x:${gid}:\n`);
  });

  it('leaves a known uid alone', () => {
    const before = `root:x:0:0:root:/root:/bin/bash\nhost:x:${uid}:${gid}::/home/host:/bin/sh\n`;
    writeFileSync(passwd, before);
    expect(start({ HOME: '/' })).toMatchObject({ home: '/', user: '' });
    expect(readFileSync(passwd, 'utf8')).toBe(before);
  });
});
