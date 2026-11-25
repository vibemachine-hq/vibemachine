#!/usr/bin/env node
import { processIO } from './io.js';
import { main } from './index.js';

process.exitCode = await main(process.argv.slice(2), await processIO());
