// Entry of the bundled `vibem-mcp` (task 144): `build.mjs` bundles it into `dist/bundle/mcp.mjs`.
import { processIO } from './io.js';
import { runStdioMcp } from './mcp.js';

const io = await processIO();
await runStdioMcp(io, process.stdin, (s) => process.stdout.write(s));
