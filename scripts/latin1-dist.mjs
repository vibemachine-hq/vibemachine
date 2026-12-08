#!/usr/bin/env node
// One-byte module sources (task VM-1212): `node scripts/latin1-dist.mjs <dist dir>…` rewrites every character above
// U+00FF in the built `*.js` files as a `\uXXXX` escape (a surrogate pair for astral characters) and shifts the
// columns of their sourcemaps to match. V8 keeps each module's source text on the heap for the life of the process,
// and one such character (an em dash in a comment is enough) makes it a two-byte string: the master carried ~13 MB of
// sources where ~7 MB would do.
//
// The meaning stays the same: in comments the escape is only text; in string literals, cooked template text, regular
// expressions (BMP characters and, with the u/v flag, surrogate pairs) and identifiers (BMP only) an escape is the
// character. Left alone: tagged templates (the tag may read the raw text: String.raw) and identifiers with astral
// characters. A character escaped by a backslash (`\—`, an identity escape) loses that backslash. A file that does not
// parse afterwards is left as it was (and the run fails, so it is noticed).
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const WIDE = /[\u0100-\u{10FFFF}]/u;

const hex = (n) => `\\u${n.toString(16).toUpperCase().padStart(4, '0')}`;

/** Source ranges [start, end) whose characters must stay as they are: tagged templates, astral identifiers. */
function keepRanges(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const ranges = [];
  const visit = (node) => {
    if (ts.isTaggedTemplateExpression(node)) ranges.push([node.template.getStart(sf), node.template.end]);
    else if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && /[\u{10000}-\u{10FFFF}]/u.test(node.text))
      ranges.push([node.getStart(sf), node.end]);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { ranges, diagnostics: sf.parseDiagnostics.length };
}

/**
 * The rewritten text and the edits made, per generated line: `[column of the character in the old line, extra
 * characters]` (for the sourcemap). Null when nothing changed.
 */
export function escapeWide(text, file = 'module.js') {
  if (!WIDE.test(text)) return null;
  const { ranges, diagnostics } = keepRanges(file, text);
  if (diagnostics) return null; // not plain JS: leave it alone
  const kept = (i) => ranges.some(([a, b]) => i >= a && i < b);
  let out = '';
  let line = 0;
  let lineStart = 0;
  const edits = new Map();
  let changed = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      out += '\n';
      line++;
      lineStart = i + 1;
      continue;
    }
    if (code <= 0xff || kept(i)) {
      out += text[i];
      continue;
    }
    // A surrogate pair is one character: two escapes.
    const pair = code >= 0xd800 && code <= 0xdbff && i + 1 < text.length;
    const n = pair ? 2 : 1;
    const esc = pair ? hex(code) + hex(text.charCodeAt(i + 1)) : hex(code);
    // `\—` (an identity escape of the character): the backslash goes, else it would escape the new backslash.
    let slashes = 0;
    while (out.length - slashes > 0 && out[out.length - 1 - slashes] === '\\') slashes++;
    let removed = 0;
    if (slashes % 2 === 1) {
      out = out.slice(0, -1);
      removed = 1;
    }
    out += esc;
    const list = edits.get(line) ?? [];
    list.push([i - lineStart, esc.length - n - removed]);
    edits.set(line, list);
    changed = true;
    i += n - 1;
  }
  if (!changed) return null;
  if (keepRanges(file, out).diagnostics) throw new Error(`${file}: does not parse after escaping`);
  return { text: out, edits };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = Object.fromEntries([...B64].map((c, i) => [c, i]));

function decodeVlq(segment) {
  const values = [];
  let value = 0;
  let shift = 0;
  for (const c of segment) {
    const digit = B64_INDEX[c];
    value += (digit & 31) << shift;
    if (digit & 32) shift += 5;
    else {
      values.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
  }
  return values;
}

function encodeVlq(values) {
  let out = '';
  for (const v of values) {
    let n = v < 0 ? (-v << 1) | 1 : v << 1;
    do {
      let digit = n & 31;
      n >>>= 5;
      if (n) digit |= 32;
      out += B64[digit];
    } while (n);
  }
  return out;
}

/**
 * Sourcemap `mappings` with the generated columns of the edited lines moved: a segment after an escaped character
 * moves by the characters the escape added (and before it the identity-escape backslash it removed, if any).
 */
export function shiftMappings(mappings, edits) {
  const lines = mappings.split(';');
  return lines
    .map((line, n) => {
      const list = edits.get(n);
      if (!list || !line) return line;
      let prevOld = 0;
      let prevNew = 0;
      return line
        .split(',')
        .map((segment) => {
          const values = decodeVlq(segment);
          const oldCol = prevOld + values[0];
          prevOld = oldCol;
          let newCol = oldCol;
          for (const [col, extra] of list) if (col < oldCol) newCol += extra;
          values[0] = newCol - prevNew;
          prevNew = newCol;
          return encodeVlq(values);
        })
        .join(',');
    })
    .join(';');
}

/** Rewrites one built file (and its `.map`); true when it changed. */
export function rewriteFile(path) {
  const text = readFileSync(path, 'utf8');
  const result = escapeWide(text, path);
  if (!result) return false;
  writeFileSync(path, result.text);
  const mapPath = `${path}.map`;
  if (existsSync(mapPath)) {
    const map = JSON.parse(readFileSync(mapPath, 'utf8'));
    map.mappings = shiftMappings(map.mappings, result.edits);
    writeFileSync(mapPath, JSON.stringify(map));
  }
  return true;
}

function* jsFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* jsFiles(p);
    else if (/\.(m|c)?js$/.test(name)) yield p;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let files = 0;
  let changed = 0;
  for (const dir of process.argv.slice(2)) {
    for (const f of jsFiles(dir)) {
      files++;
      if (rewriteFile(f)) changed++;
    }
  }
  console.log(`latin1-dist: ${changed} of ${files} files escaped to one-byte sources`);
}
