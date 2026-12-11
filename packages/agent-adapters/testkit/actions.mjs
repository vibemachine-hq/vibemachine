/**
 * Tool effects of the mock CLIs: scenario tool calls are really executed in the working directory, so the loop,
 * guards, monitor and merges see real files and commits (SPEC §17.31).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * @typedef {{ output: string, isError: boolean, exitCode: number }} ShellResult
 * @param {string} command
 * @param {{ cwd: string, timeoutMs?: number }} opts
 * @returns {Promise<ShellResult>}
 */
export function runShell(command, { cwd, timeoutMs = 120_000 }) {
  return new Promise((done) => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    /** @type {Buffer[]} */
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => chunks.push(c));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      done({ output: String(err), isError: true, exitCode: 127 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks).toString('utf8');
      const exitCode = timedOut ? 124 : (code ?? 1);
      done({
        output: timedOut ? `${output}\nCommand timed out after ${timeoutMs}ms` : output,
        isError: exitCode !== 0,
        exitCode,
      });
    });
  });
}

/** @returns {{ path: string, created: boolean }} */
export function writeFile(cwd, path, content) {
  const abs = resolve(cwd, path);
  const created = !existsSync(abs);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return { path: abs, created };
}

/** Claude-style edit: `old` must occur (exactly once unless `all`). @returns {{ path: string, error?: string }} */
export function editFile(cwd, path, oldText, newText, all) {
  const abs = resolve(cwd, path);
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    return { path: abs, error: `File does not exist: ${abs}` };
  }
  const count = oldText ? text.split(oldText).length - 1 : 0;
  if (count === 0) return { path: abs, error: `String to replace not found in file.\nString: ${oldText}` };
  if (count > 1 && !all) {
    return { path: abs, error: `Found ${count} matches of the string to replace, but replace_all is false.` };
  }
  writeFileSync(abs, all ? text.split(oldText).join(newText) : text.replace(oldText, () => newText));
  return { path: abs };
}

/** @returns {{ path: string, content?: string, error?: string }} */
export function readFile(cwd, path) {
  const abs = resolve(cwd, path);
  try {
    return { path: abs, content: readFileSync(abs, 'utf8') };
  } catch {
    return { path: abs, error: `File does not exist: ${abs}` };
  }
}

/** Deterministic filler of `bytes` bytes in 100-byte lines (huge-output injection). */
export function filler(bytes) {
  const line = `${'x'.repeat(99)}\n`;
  return line.repeat(Math.floor(bytes / 100)) + 'x'.repeat(bytes % 100);
}

/** Writes one line to stdout, waiting for the pipe to drain (huge lines must arrive whole before exit). */
export function writeLine(line) {
  return new Promise((done) => {
    if (process.stdout.write(`${line}\n`)) done(undefined);
    else process.stdout.once('drain', () => done(undefined));
  });
}

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * A scenario `delay` step's wait: `ms` × `VIBEM_MOCK_TIME_SCALE` (default 1; e.g. 0.01 for tests that check output
 * shape, not timing — VM-1495). Only delay steps scale: hangs, stalls and login waits keep their own knobs.
 */
export function delayMs(ms, env = process.env) {
  const raw = env.VIBEM_MOCK_TIME_SCALE;
  const scale = raw === undefined || raw === '' ? 1 : Number(raw);
  return Number.isFinite(scale) && scale >= 0 ? Math.round(ms * scale) : ms;
}

/** Blocks forever (hang/stall injection); the process ends only by a signal. */
export function hangForever() {
  setInterval(() => {}, 1 << 30);
  return new Promise(() => {});
}

/** Rough token estimate of a text (chars / 4). */
export const tokens = (text) => Math.max(1, Math.ceil(text.length / 4));
