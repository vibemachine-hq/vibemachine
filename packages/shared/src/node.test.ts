// Task VM-762: `@vibem/shared/node` is what the node agent loads at start; it must stay free of the heavy parts of
// the full entry (config schema, API routes, OpenAPI, client, MCP, formatters: ~19 MB RSS the node never used).
// Walks the runtime import graph of node.ts (type-only imports are erased and skipped).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as nodeEntry from './node.js';

const RUNTIME_IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

function runtimeGraph(entry: string): { files: string[]; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    for (const m of readFileSync(file, 'utf8').matchAll(RUNTIME_IMPORT)) {
      const spec = m[1]!;
      if (spec.startsWith('.')) visit(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
      else packages.add(spec);
    }
  };
  visit(entry);
  return { files: [...files].map((f) => f.slice(f.indexOf('/src/') + 5)).sort(), packages };
}

describe('@vibem/shared/node (task VM-762)', () => {
  it('loads only the node channel schemas and rules, not the config schema, API or client', () => {
    const { files, packages } = runtimeGraph(fileURLToPath(new URL('./node.ts', import.meta.url)));
    expect([...packages].filter((p) => !p.startsWith('node:'))).toEqual(['zod']);
    const heavy = files.filter(
      (f) =>
        f === 'index.ts' ||
        f === 'config/schema.ts' ||
        f === 'config/index.ts' ||
        f === 'schemas/index.ts' ||
        /^(api\/routes|openapi|client|mcp|format|extensions)\b/.test(f),
    );
    expect(heavy).toEqual([]);
  });

  it('exposes what the node agent parses and the probe uses', () => {
    expect(typeof nodeEntry.MasterToNodeMessage.safeParse).toBe('function');
    expect(typeof nodeEntry.MasterToProbeMessage.safeParse).toBe('function');
    expect(typeof nodeEntry.Redactor).toBe('function');
    expect(nodeEntry.API_PREFIX).toBe('/api/v1');
  });
});
