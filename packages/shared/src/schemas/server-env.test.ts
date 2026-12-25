// The server settings from the environment (VM-2847): the table of docs/INSTALL.md comes from the list, and no
// variable of the installation guides is missing. VIBEM_UPDATE_SERVER_ENV_DOCS=1 rewrites the table.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { plainMeaning, SERVER_ENV, serverEnvTable } from './server-env.js';

const root = join(import.meta.dirname, '..', '..', '..', '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const names = new Set(SERVER_ENV.map((v) => v.name));

/** Variables of the guides that are no setting of a running master, by why. */
const ELSEWHERE = new Set([
  // Building the images from source.
  'VIBEM_BUILD_CONCURRENCY',
  'VIBEM_BUILD_NODE_OPTIONS',
  'VIBEM_BUILD_NOCHECK',
  // The vibem CLI and install.sh.
  'VIBEM_API',
  'VIBEM_INSTALL_HEALTH_TIMEOUT',
  'VIBEM_INSTALL_VERSION',
  // Node containers on other machines (their join and their own limits).
  'VIBEM_MASTER_URL',
  'VIBEM_JOIN_TOKEN',
  'VIBEM_JOIN_CA_SHA256',
  'VIBEM_NODE_MEM_LIMIT',
  'VIBEM_HEAP_MB',
  'VIBEM_BINFMT_DIR',
]);

describe('server settings from the environment', () => {
  it('lists every variable the installation guides document for owners', () => {
    for (const file of ['docs/INSTALL.md', 'docs/INSTALL-NATIVE.md', 'docs/INSTALL-NODE.md']) {
      const used = new Set([...read(file).matchAll(/\bVIBEM_[A-Z0-9_]*[A-Z0-9]\b/g)].map((m) => m[0]));
      used.delete('VIBEM_UPDATE_SERVER_ENV_DOCS');
      expect(
        [...used].filter((n) => !names.has(n) && !ELSEWHERE.has(n)),
        file,
      ).toEqual([]);
    }
    expect(names.size).toBe(SERVER_ENV.length);
  });

  it('the table of docs/INSTALL.md is the list', () => {
    const doc = read('docs/INSTALL.md');
    const at = /(<!-- server-env:start [^>]*-->\n\n)([\s\S]*?)(\n*<!-- server-env:end -->)/;
    if (process.env.VIBEM_UPDATE_SERVER_ENV_DOCS === '1') {
      writeFileSync(
        join(root, 'docs/INSTALL.md'),
        doc.replace(at, (_, start: string) => `${start}${serverEnvTable()}\n\n<!-- server-env:end -->`),
      );
    }
    expect(at.exec(read('docs/INSTALL.md'))?.[2]).toBe(serverEnvTable());
  });

  it('docker-compose.yml hands over what only Compose reads', () => {
    const compose = read('docker-compose.yml');
    const proxy = read('docker-compose.proxy.yml');
    for (const v of SERVER_ENV.filter((x) => x.only !== 'standalone')) {
      const line = v.host ? `        ${v.name}=\${${v.name}:-}` : `\${${v.name}:-`;
      expect(v.host === 'proxy' ? proxy : compose, v.name).toContain(line);
    }
  });

  it('a meaning without markdown', () => {
    expect(plainMeaning('see ([`A.md`](A.md)); `off` = none')).toBe('see (A.md); off = none');
  });
});
