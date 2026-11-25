// Task 227: `@vibem/shared/light` must not load zod (or the schema modules) at runtime — the CLI's startup budget
// depends on it. Walks the runtime import graph of light.ts (type-only imports are erased and skipped).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as light from './light.js';

const RUNTIME_IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

function runtimeGraph(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(RUNTIME_IMPORT)) {
      const spec = m[1]!;
      if (spec.startsWith('.')) visit(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
      else packages.add(spec);
    }
  };
  visit(entry);
  return { files, packages };
}

describe('@vibem/shared/light (task 227)', () => {
  it('has no runtime path to zod or the schema registry', () => {
    const { files, packages } = runtimeGraph(fileURLToPath(new URL('./light.ts', import.meta.url)));
    expect([...packages].filter((p) => !p.startsWith('node:'))).toEqual([]);
    const rel = [...files].map((f) => f.slice(f.indexOf('/src/') + 5)).sort();
    expect(rel.filter((f) => f === 'api/routes.ts' || f === 'schemas/index.ts')).toEqual([]);
  });

  it('exposes the client, constants and formatters the CLI uses', () => {
    expect(typeof light.createClient).toBe('function');
    expect(typeof light.ApiError).toBe('function');
    expect(typeof light.formatTaskNext).toBe('function');
    expect(light.TASK_ACTIONS).toContain('done');
    expect(light.ROUTE_MANIFEST.getHealth).toEqual({
      operationId: 'getHealth',
      method: 'GET',
      path: '/health',
      body: false,
    });
  });
});
