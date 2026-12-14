#!/usr/bin/env node
// `tsc <args>` for the package builds of master, node and web (task VM-1933). With VIBEM_BUILD_NOCHECK=1 the build
// emits without type checking (`--noCheck`; a `--noEmit` call, which only checks, is skipped): master's full check
// alone needs ~1.9 GB, more than the 2 GB a run's Docker proxy grants an image build (docker_in_run.mem_limit_mb), and
// small hosts building from source fail the same way; the emit alone needs ~0.75 GB. The quality gate type-checks
// every change (`pnpm typecheck`), so an image built this way runs code that was checked. Used by
// scripts/image-build.sh inside runs and install.sh --from-source on small machines; unset = a normal checked build.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const args = process.argv.slice(2);
const noCheck = process.env.VIBEM_BUILD_NOCHECK === '1';
if (noCheck && args.includes('--noEmit')) {
  console.error('tsc-build: VIBEM_BUILD_NOCHECK=1, type check skipped');
  process.exit(0);
}
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const res = spawnSync(process.execPath, [tsc, ...args, ...(noCheck ? ['--noCheck'] : [])], { stdio: 'inherit' });
if (res.error) throw res.error;
process.exit(res.status ?? 1);
