// Entry of the bundled CLI (task 227): `build.mjs` bundles this module (and everything it imports, sources included)
// into `dist/bundle/main.mjs`; the tiny `dist/bundle/vibem.mjs` enables the compile cache and then imports it.
export { main } from './index.js';
export { processIO } from './io.js';
