#!/usr/bin/env node
/**
 * Installs the mock CLIs as a tool version `mock` (SPEC §17.30/§17.31): copies the test kit (with its `yaml`
 * dependency) into `<prefix>/lib/vibem-mock/` and writes launchers `<prefix>/bin/claude` and/or `<prefix>/bin/codex`
 * (npm-prefix layout, so `<node-data>/tools/claude/mock` works like a real version). The copy is self-contained: it
 * runs anywhere with Node 22, e.g. bind-mounted into a run container.
 *
 *   node packages/agent-adapters/testkit/install.mjs <prefix> [claude] [codex] [--scenario <name|path>]
 */
import { chmodSync, cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * @param {string} prefix
 * @param {{ tools?: ('claude' | 'codex')[], scenario?: string }} [opts]
 * @returns {{ prefix: string, bin: Partial<Record<'claude' | 'codex', string>> }}
 */
export function installMockTools(prefix, opts = {}) {
  const root = resolve(prefix);
  const lib = join(root, 'lib', 'vibem-mock');
  mkdirSync(lib, { recursive: true });
  for (const f of readdirSync(HERE)) {
    if (f.endsWith('.mjs') || f === 'scenarios' || f === 'README.md') {
      cpSync(join(HERE, f), join(lib, f), { recursive: true });
    }
  }
  const yamlDir = dirname(createRequire(import.meta.url).resolve('yaml/package.json'));
  cpSync(yamlDir, join(lib, 'node_modules', 'yaml'), { recursive: true, dereference: true });
  mkdirSync(join(root, 'bin'), { recursive: true });
  /** @type {Partial<Record<'claude' | 'codex', string>>} */
  const bin = {};
  for (const tool of opts.tools ?? ['claude', 'codex']) {
    const path = join(root, 'bin', tool);
    const scenario = opts.scenario
      ? `VIBEM_MOCK_SCENARIO="\${VIBEM_MOCK_SCENARIO:-${opts.scenario.replace(/["$`\\}]/g, '\\$&')}}"\nexport VIBEM_MOCK_SCENARIO\n`
      : '';
    writeFileSync(
      path,
      `#!/bin/sh\n# VibeMachine mock ${tool} (tool version "mock", SPEC §17.31)\n${scenario}` +
        `exec node "$(dirname "$0")/../lib/vibem-mock/mock-cli.mjs" ${tool} "$@"\n`,
    );
    chmodSync(path, 0o755);
    bin[tool] = path;
  }
  return { prefix: root, bin };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--scenario');
  const scenario = at >= 0 ? args.splice(at, 2)[1] : undefined;
  const [prefix, ...tools] = args;
  if (!prefix || tools.some((t) => t !== 'claude' && t !== 'codex')) {
    process.stderr.write('usage: install.mjs <prefix> [claude] [codex] [--scenario <name|path>]\n');
    process.exit(2);
  }
  const { bin } = installMockTools(prefix, {
    ...(tools.length ? { tools: /** @type {('claude' | 'codex')[]} */ (tools) } : {}),
    ...(scenario ? { scenario } : {}),
  });
  for (const path of Object.values(bin)) process.stdout.write(`${path}\n`);
}
