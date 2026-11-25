#!/usr/bin/env node
// Startup budget (task 197, < 300 ms on the Pi): reuse V8's compiled code across invocations (Node's on-disk compile
// cache; NODE_DISABLE_COMPILE_CACHE=1 turns it off), then load the CLI. Static imports would be evaluated before
// the cache is enabled, so the CLI is imported dynamically.
import module from 'node:module';

module.enableCompileCache?.();
const { processIO } = await import('./io.js');
const { main } = await import('./index.js');
process.exitCode = await main(process.argv.slice(2), await processIO());
