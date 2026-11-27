#!/usr/bin/env node
// Licence check: fails when any dependency has a licence outside the permissive allowlist.
// Production dependencies must be in `allowed` or `alsoPermissive`; dev-only dependencies may additionally be
// listed by name in `devOnlyExceptions` (with a reason). Copyleft (GPL/AGPL/LGPL/SSPL/EUPL…) is never accepted
// for production dependencies, and dev exceptions cannot cover strong copyleft either. Font packages listed by name in
// `fontAssets` may be OFL-1.1 (and only that) — font files, never code (decision 62).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STRONG_COPYLEFT = /\b(A?GPL|SSPL|EUPL|OSL|CPAL|RPL)\b/i;

/**
 * Splits an SPDX expression into alternatives (OR) of conjunctions (AND).
 * "(MIT OR Apache-2.0)" -> [["MIT"], ["Apache-2.0"]]; "MIT AND CC-BY-3.0" -> [["MIT", "CC-BY-3.0"]].
 * Nested parentheses are flattened, which is conservative enough for package licences.
 * @param {string} expr
 * @returns {string[][]}
 */
export function parseSpdx(expr) {
  const cleaned = expr.replace(/[()]/g, ' ').trim();
  if (!cleaned) return [[]];
  return cleaned.split(/\s+OR\s+/i).map((alt) =>
    alt
      .split(/\s+AND\s+/i)
      .map((s) => s.trim().replace(/\s+WITH\s+.*/i, ''))
      .filter(Boolean),
  );
}

/**
 * @param {string} license SPDX expression as reported by pnpm
 * @param {Set<string>} ok accepted identifiers
 */
export function isAccepted(license, ok) {
  return parseSpdx(license).some((conj) => conj.length > 0 && conj.every((id) => ok.has(id)));
}

/**
 * @typedef {{ name: string, license: string, versions?: string[] }} Pkg
 * @typedef {{ allowed: string[], alsoPermissive?: string[], devOnlyExceptions?: Record<string, string>,
 *   fontAssets?: Record<string, string> }} Policy
 * @param {{ prod: Pkg[], all: Pkg[], policy: Policy }} input
 * @returns {string[]} violations, empty when compliant
 */
export function checkLicenses({ prod, all, policy }) {
  const ok = new Set([...policy.allowed, ...(policy.alsoPermissive ?? [])]);
  const exceptions = policy.devOnlyExceptions ?? {};
  const fonts = policy.fontAssets ?? {};
  const prodNames = new Set(prod.map((p) => p.name));
  const violations = [];
  const seen = new Set();
  for (const pkg of [...prod, ...all]) {
    const key = `${pkg.name}@${(pkg.versions ?? []).join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const license = pkg.license || 'UNKNOWN';
    if (isAccepted(license, ok)) continue;
    if (fonts[pkg.name] && isAccepted(license, new Set(['OFL-1.1']))) continue;
    const isProd = prodNames.has(pkg.name);
    const strong = STRONG_COPYLEFT.test(license);
    if (!isProd && !strong && exceptions[pkg.name]) continue;
    violations.push(`${pkg.name} ${(pkg.versions ?? []).join(',')}: ${license}${isProd ? ' (production)' : ' (dev)'}`);
  }
  return violations;
}

/** @param {Record<string, Pkg[]>} byLicense output of `pnpm licenses list --json` */
export function flatten(byLicense) {
  return Object.entries(byLicense).flatMap(([license, pkgs]) =>
    pkgs.map((p) => ({ ...p, license: p.license ?? license })),
  );
}

function pnpmLicenses(prodOnly) {
  const args = ['licenses', 'list', '--json', '-r', ...(prodOnly ? ['--prod'] : [])];
  const out = execFileSync('pnpm', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return flatten(JSON.parse(out || '{}'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const policy = JSON.parse(readFileSync(join(root, 'scripts/license-policy.json'), 'utf8'));
  const prod = pnpmLicenses(true);
  const all = pnpmLicenses(false);
  const violations = checkLicenses({ prod, all, policy });
  if (violations.length > 0) {
    console.error('Licence check failed — dependencies outside the permissive allowlist:');
    for (const v of violations) console.error(`  ${v}`);
    console.error('See scripts/license-policy.json and CONTRIBUTING.md.');
    process.exit(1);
  }
  console.log(`Licence check ok: ${all.length} packages (${prod.length} production).`);
}
