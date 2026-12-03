/**
 * `GET /native-bundles` and `GET /native-bundles/:file` (SPEC §3.4, task VM-590): the native release bundles in the
 * master's bundle directory (`VIBEM_NATIVE_BUNDLE_DIR`, default `<data dir>/bundles`), where the owner or a release job
 * drops `vibemachine-<version>-linux-<arch>.tar.gz` with its `.sha256`. `vibem self-update` on a node lists them with
 * its node token and downloads the one for its arch. Owner, global controller and node tokens; never public (the
 * bundles are large: no anonymous downloads).
 */
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { filtersOf, routes, scanNativeBundles, type BundleDirReader, type NativeBundle } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

export const nodeBundleDirReader: BundleDirReader = {
  list: (dir) => readdir(dir).catch(() => []),
  stat: async (path) => {
    const st = await stat(path).catch(() => null);
    return st?.isFile() ? { bytes: st.size, mtimeMs: st.mtimeMs } : null;
  },
  readText: (path) => readFile(path, 'utf8').catch(() => null),
};

export async function listNativeBundles(dir: string, build: string, fs = nodeBundleDirReader): Promise<NativeBundle[]> {
  return (await scanNativeBundles(dir, fs)).map((b) => ({ ...b, master_build: b.version === build }));
}

export function registerNativeBundleRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  opts: { dir: string; build: string },
): void {
  registerRoute(api, routes.listNativeBundles, deps, async ({ query, principal }) => {
    // Newest first is the scan's order (semver, then file time): the rank is the stable sort key for paging.
    const items = await listNativeBundles(opts.dir, opts.build);
    const rank = new Map(items.map((b, i) => [b, i]));
    return pageList(items, query, principal, {
      filters: filtersOf(routes.listNativeBundles),
      sort: (b) => [rank.get(b)!, b.file],
    });
  });
  registerRoute(api, routes.getNativeBundle, deps, async ({ params, reply }) => {
    // Only what the listing shows: a bundle name (no paths) with a valid checksum beside it.
    const b = (await listNativeBundles(opts.dir, opts.build)).find((x) => x.file === params.file);
    if (!b) throw new HttpError(404, 'not_found', `no native bundle ${params.file} on this master`);
    reply
      .type('application/gzip')
      .header('content-length', b.bytes)
      .header('x-checksum-sha256', b.sha256)
      .header('cache-control', 'no-store')
      .header('content-disposition', `attachment; filename="${b.file}"`);
    return reply.send(createReadStream(`${opts.dir}/${b.file}`)) as never;
  });
}
