import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderRouteManifest } from './manifest-gen.js';
import { routes } from './routes.js';

const file = fileURLToPath(new URL('./manifest.ts', import.meta.url));

describe('route manifest (task 227)', () => {
  it('matches the route registry (regenerate with VIBEM_UPDATE_MANIFEST=1)', () => {
    const expected = renderRouteManifest(routes);
    if (process.env.VIBEM_UPDATE_MANIFEST === '1') writeFileSync(file, expected);
    expect(readFileSync(file, 'utf8')).toBe(expected);
  });
});
