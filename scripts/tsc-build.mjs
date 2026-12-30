#!/usr/bin/env node
// `tsc <args>` for `pnpm typecheck` and the package builds of master, node and web (task VM-1933). With
// VIBEM_BUILD_NOCHECK=1 the build emits without type checking (`--noCheck`; a `--noEmit` call, which only checks, is
// skipped): master's full check alone needs ~2.2 GB, more than the 2 GB a run's Docker proxy grants an image build
// (docker_in_run.mem_limit_mb), and small hosts building from source fail the same way; the emit alone needs ~0.75 GB.
// The quality gate type-checks every change (`pnpm typecheck`), so an image built this way runs code that was checked.
// Used by scripts/image-build.sh inside runs and install.sh --from-source on small machines; unset = a normal checked
// build.
// Heap (task VM-3131): master's check needs ~2.2 GB and the tests' check more, but Node's default limit is ~2.2 GB on
// an 8 GB machine. tsc therefore gets at least TSC_HEAP_MB; a limit in NODE_OPTIONS wins (the image build sets one).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { getHeapStatistics } from 'node:v8';

const TSC_HEAP_MB = 3584;

const args = process.argv.slice(2);
const noCheck = process.env.VIBEM_BUILD_NOCHECK === '1';
if (noCheck && args.includes('--noEmit')) {
  console.error('tsc-build: VIBEM_BUILD_NOCHECK=1, type check skipped');
  process.exit(0);
}
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const heapSet = /--max[-_]old[-_]space[-_]size/.test(process.env.NODE_OPTIONS ?? '');
const heapEnough = getHeapStatistics().heap_size_limit >= TSC_HEAP_MB * 1024 * 1024;
const nodeArgs = heapSet || heapEnough ? [] : [`--max-old-space-size=${TSC_HEAP_MB}`];
const res = spawnSync(process.execPath, [...nodeArgs, tsc, ...args, ...(noCheck ? ['--noCheck'] : [])], {
  stdio: 'inherit',
});
if (res.error) throw res.error;
process.exit(res.status ?? 1);
