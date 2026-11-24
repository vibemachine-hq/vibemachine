/**
 * Build step: writes the OpenAPI document next to the compiled package (`dist/openapi.json`).
 * Usage: `node dist/openapi/write.js [outFile]`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOpenApi } from './build.js';

const here = dirname(fileURLToPath(import.meta.url));
const outFile = resolve(process.argv[2] ?? resolve(here, '..', 'openapi.json'));
const doc = buildOpenApi();
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(doc, null, 2)}\n`);
const ops = Object.values(doc.paths).reduce((n, item) => n + Object.keys(item).length, 0);
console.log(`openapi: ${ops} operations, ${Object.keys(doc.components.schemas).length} schemas → ${outFile}`);
