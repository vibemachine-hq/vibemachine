// Task VM-762: the node agent takes runtime values from `@vibem/shared/node`, never from the full `@vibem/shared`
// entry (types are fine: `import type` is erased). One value import from the full entry loads the config schema,
// API routes and client again (~19 MB RSS on every node).
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('.', import.meta.url));
const FULL_ENTRY_VALUE_IMPORT = /^\s*(?:import|export)\s+(?!type\b)[^'";]*?\sfrom\s+['"]@vibem\/shared['"]/m;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('node imports of @vibem/shared (VM-762)', () => {
  it('no runtime import of the full entry outside tests', () => {
    const offenders = sources(SRC).filter((f) => FULL_ENTRY_VALUE_IMPORT.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });

  it('the check catches a mixed import', () => {
    const src = "import {\n  VIBEM_LABELS,\n  type NodeInventory,\n} from '@vibem/shared';\n";
    expect(FULL_ENTRY_VALUE_IMPORT.test(src)).toBe(true);
    expect(FULL_ENTRY_VALUE_IMPORT.test("import type { NodeInventory } from '@vibem/shared';\n")).toBe(false);
  });
});
