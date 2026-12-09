// Bundles the vibem CLI (task 227, decision 43): one ESM file with every workspace dependency inlined (built from
// sources through the `@vibem/source` condition) plus a tiny bin that enables Node's compile cache *before* the
// bundle is compiled, so warm starts reuse V8's code cache. Usage: `node build.mjs [outdir]` (default dist/bundle).
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));

export const BIN = `#!/usr/bin/env node
// vibem (bundled, task 227): compile cache first, then the bundle.
import module from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
if (!process.env.NODE_DISABLE_COMPILE_CACHE) {
  try {
    const base = process.env.XDG_CACHE_HOME || join(process.env.HOME || homedir(), '.cache');
    module.enableCompileCache?.(join(base, 'vibem', 'compile-cache'));
  } catch {}
}
const { main, processIO } = await import('./main.mjs');
process.exitCode = await main(process.argv.slice(2), await processIO());
`;

/**
 * The build stamp baked into the bundle (task VM-533: `vibem --version` = `<version>+<short sha>`): the repo's
 * `scripts/build-info.mjs` (VIBEM_BUILD_COMMIT/DIRTY/PACKAGE_VERSION or git); without it (the run image copies only
 * the CLI and shared packages) the same env alone, else unknown. `version` null = package.json's (VERSION of
 * @vibem/shared); a nightly (VM-1385) carries its own (`0.5.1-nightly.20261209`). `load` is a seam for tests.
 */
export async function stamp(load = () => import('../../scripts/build-info.mjs'), env = process.env) {
  const val = (k) => (env[k] ?? '').trim() || null;
  try {
    const { buildInfo } = await load();
    const info = buildInfo();
    return { version: info.version ?? val('VIBEM_BUILD_PACKAGE_VERSION'), commit: info.commit, dirty: info.dirty };
  } catch {
    const commit = val('VIBEM_BUILD_COMMIT') ?? '';
    const dirty = val('VIBEM_BUILD_DIRTY');
    return {
      version: val('VIBEM_BUILD_PACKAGE_VERSION'),
      commit: /^[0-9a-f]{7,40}$/.test(commit) ? commit : null,
      dirty: dirty ? dirty === '1' || dirty === 'true' : null,
    };
  }
}

/** Subdirectory of the bundle with the lazily loaded chunks (VM-1127); copied along with `main.mjs`. */
export const CHUNKS_DIR = 'chunks';

export async function bundleCli(outdir = join(here, 'dist', 'bundle')) {
  const out = resolve(outdir);
  await mkdir(out, { recursive: true });
  const define = { __VIBEM_CLI_BUILD__: JSON.stringify(await stamp()) };
  // Code splitting (VM-1127): the command modules are imported lazily (`src/commands/registry.ts`) and land in
  // `chunks/`, so a start compiles `main.mjs` and the chunks of the command it runs, not every command. A rebuild
  // replaces the chunks (their names carry a content hash).
  await rm(join(out, CHUNKS_DIR), { recursive: true, force: true });
  await build({
    entryPoints: { main: join(here, 'src', 'bundle-entry.ts') },
    outdir: out,
    outExtension: { '.js': '.mjs' },
    splitting: true,
    chunkNames: `${CHUNKS_DIR}/[name]-[hash]`,
    define,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    conditions: ['@vibem/source'],
    minifySyntax: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  await writeFile(join(out, 'vibem.mjs'), BIN);
  await chmod(join(out, 'vibem.mjs'), 0o755);
  // vibem-mcp (task 144): the stdio MCP server, a separate bundle (it needs the zod schemas the CLI avoids).
  await build({
    entryPoints: [join(here, 'src', 'mcp-entry.ts')],
    outfile: join(out, 'vibem-mcp.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    conditions: ['@vibem/source'],
    minifySyntax: true,
    legalComments: 'none',
    logLevel: 'warning',
    banner: { js: '#!/usr/bin/env node' },
  });
  await chmod(join(out, 'vibem-mcp.mjs'), 0o755);
  return join(out, 'vibem.mjs');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await bundleCli(process.argv[2]));
}
