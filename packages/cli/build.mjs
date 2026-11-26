// Bundles the vibem CLI (task 227, decision 43): one ESM file with every workspace dependency inlined (built from
// sources through the `@vibem/source` condition) plus a tiny bin that enables Node's compile cache *before* the
// bundle is compiled, so warm starts reuse V8's code cache. Usage: `node build.mjs [outdir]` (default dist/bundle).
import { chmod, mkdir, writeFile } from 'node:fs/promises';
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

export async function bundleCli(outdir = join(here, 'dist', 'bundle')) {
  const out = resolve(outdir);
  await mkdir(out, { recursive: true });
  await build({
    entryPoints: [join(here, 'src', 'bundle-entry.ts')],
    outfile: join(out, 'main.mjs'),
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
