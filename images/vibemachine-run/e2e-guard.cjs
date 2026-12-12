// Dev runs verify without e2e (task VM-1031, owner decision 2026-12-06): e2e/Playwright runs only in test runs. The
// run entrypoint preloads this file into every Node process of a dev run (NODE_OPTIONS --require, when the master sets
// VIBEM_E2E_GUARD=1; the owner lifts it with prompt_builder.dev.verification=full, VM-1602). It ends `playwright
// test` (directly, through npx, a package script or node_modules/.bin) and `cypress run|open` before they start a
// browser; every other Node process is left alone. CommonJS on purpose: a --require preload must not depend on the
// project's module type.
'use strict';

const script = String(process.argv[1] || '').replace(/\\/g, '/');
// The subcommand anywhere among the arguments: options with values may come first (`--config x test`).
const args = process.argv.slice(2);
const playwright =
  /\/node_modules\/(?:@playwright\/test|playwright)\/(?:cli|lib\/cli\/cli|lib\/program)\.js$/.test(script) ||
  /\/node_modules\/\.bin\/playwright$/.test(script);
const cypress = /\/node_modules\/cypress\/(?:bin\/cypress|index\.js)$/.test(script);

if ((playwright && args.includes('test')) || (cypress && (args.includes('run') || args.includes('open')))) {
  process.stderr.write(
    'vibem: e2e tests run only in test runs (VM-1031). A dev run verifies what it changed: typecheck, the tests of\n' +
      'the touched files and packages, lint. Name the e2e specs the test run should cover in the handoff.\n' +
      '(The owner can allow e2e in dev runs: prompt_builder.dev.verification=full.)\n',
  );
  process.exit(1);
}
