// Node mounts on the node (task VM-135): the real-path re-check with a fake filesystem.
import { describe, expect, it } from 'vitest';
import { checkNodeMounts, mountSourceProblem, type NodeMountFs } from './node-mounts.js';

function fakeFs(paths: Record<string, string[] | 'file'>, links: Record<string, string> = {}): NodeMountFs {
  return {
    realpath: async (p) => {
      const real = links[p] ?? p;
      if (!(real in paths)) throw new Error('ENOENT');
      return real;
    },
    isDirectoryOrFile: async (p) => p in paths,
    entries: async (p) => {
      const e = paths[p];
      return Array.isArray(e) ? e : [];
    },
  };
}

const m = (source: string, target: string, required = false, readonly = true) => ({
  source,
  target,
  readonly,
  required,
});

describe('checkNodeMounts', () => {
  it('passes existing sources and skips missing optional ones', async () => {
    const r = await checkNodeMounts([m('/srv/models', '/srv/models', true), m('/srv/gone', '/data/gone')], {
      fs: fakeFs({ '/srv/models': ['a.bin'] }),
    });
    expect(r.refused).toBeNull();
    expect(r.mounts).toEqual([{ source: '/srv/models', target: '/srv/models', readonly: true, keepOwner: true }]);
    expect(r.skipped).toEqual([
      { source: '/srv/gone', target: '/data/gone', problem: 'source /srv/gone is missing on this node' },
    ]);
  });

  it('refuses a run whose required source is missing', async () => {
    const r = await checkNodeMounts([m('/srv/gone', '/data/gone', true)], { fs: fakeFs({}) });
    expect(r.refused).toBe('required mount /srv/gone → /data/gone: source /srv/gone is missing on this node');
  });

  it('follows symlinks: a link to /etc or into a login is refused', async () => {
    const fs = fakeFs({ '/etc': [], '/home/pi/.codex': [] }, { '/srv/etc': '/etc', '/srv/codex': '/home/pi/.codex' });
    const r = await checkNodeMounts([m('/srv/etc', '/data/etc'), m('/srv/codex', '/data/codex')], { fs });
    expect(r.mounts).toEqual([]);
    expect(r.skipped[0]!.problem).toMatch(/resolves to \/etc: .*forbidden/);
    expect(r.skipped[1]!.problem).toMatch(/resolves to \/home\/pi\/.codex: .*forbidden/);
  });

  it('refuses directories holding a login and the node data dir (inside, around, as target)', async () => {
    const fs = fakeFs({ '/srv/pihome': ['.claude', 'code'], '/srv': ['vibem'], '/srv/vibem/node/cache': [] });
    const opts = { fs, dataDir: '/srv/vibem/node' };
    expect((await checkNodeMounts([m('/srv/pihome', '/data/h', true)], opts)).refused).toMatch(/holds .claude/);
    expect((await checkNodeMounts([m('/srv', '/data/s', true)], opts)).refused).toMatch(/contains \/srv\/vibem\/node/);
    expect((await checkNodeMounts([m('/srv/vibem/node/cache', '/data/c', true)], opts)).refused).toMatch(/never/);
    expect((await checkNodeMounts([m('/srv/pihome', '/srv/vibem/node', true)], opts)).refused).toMatch(/data dir/);
  });
});

describe('mountSourceProblem (task VM-226: heartbeat presence)', () => {
  it('present, missing, a login dir and the data dir, by the run-start rules', async () => {
    const fs = fakeFs({ '/srv/models': ['a.bin'], '/srv/me': ['.claude', 'code'], '/var/lib/vibem': ['accounts'] });
    expect(await mountSourceProblem('/srv/models', { fs })).toBeNull();
    expect(await mountSourceProblem('/srv/gone', { fs })).toBe('source /srv/gone is missing on this node');
    expect(await mountSourceProblem('/srv/me', { fs })).toMatch(/holds \.claude/);
    expect(await mountSourceProblem('/var/lib/vibem', { fs, dataDir: '/var/lib/vibem' })).not.toBeNull();
  });
});
