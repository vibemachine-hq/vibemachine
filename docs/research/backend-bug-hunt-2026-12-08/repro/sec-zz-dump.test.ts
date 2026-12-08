import { test } from 'vitest';
import { writeFileSync } from 'node:fs';
import { routes } from '../../../../packages/shared/src/api/routes.js';
test('dump', () => {
  const lines = Object.entries(routes).map(([k, r]: [string, any]) => `${r.method} ${r.path} [${r.scopes.join(',')}] ${k}${r.permission ? ' perm=' + JSON.stringify(r.permission) : ''}`);
  writeFileSync('/tmp/sec/routes.txt', lines.join('\n'));
});
