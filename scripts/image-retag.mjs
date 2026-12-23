#!/usr/bin/env node
// The release images (task VM-1589, release flow of 2026-12-10: a release is a tag on the tested main commit, no
// rebuild): copies the multi-arch index of a commit's main build `sha-<short>` to the release tags, byte for byte
// through the registry API, so `vX.Y.Z` (+ `latest`) has exactly the digest of `sha-<short>` and the same per-arch
// images and attestation manifests (SBOM, provenance) the index references. Nothing is built or pulled.
//   node scripts/image-retag.mjs <image> <source tag> <tag…> [--commit <sha>]
// e.g. `ghcr.io/vibemachine-hq/vibemachine sha-0123abcd v0.5.2 latest --commit <40 hex>`. Credentials for the push:
// VIBEM_RETAG_USER / VIBEM_RETAG_TOKEN (images.yml: the actor and GITHUB_TOKEN). Fails with a clear message when the
// source does not exist (the commit was never published by a main push), is no amd64 + arm64 index, or names
// another commit (`--commit`, the index annotation org.opencontainers.image.revision). Prints one line per tag.
// GHCR may answer a read right after the push with the tag's previous digest (v0.5.3: `latest` was still v0.5.2's,
// VM-2219), so each tag is read back up to VERIFY_ATTEMPTS times, VERIFY_DELAY_MS apart; every read is logged (stderr)
// with both digests and manifest types. The push itself is not repeated.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];
const PLATFORMS = ['amd64', 'arm64'];

/** How often a pushed tag is read back before the copy counts as failed, and the pause between two reads (VM-2219). */
export const VERIFY_ATTEMPTS = 6;
export const VERIFY_DELAY_MS = 5000;

/** `ghcr.io/vibemachine-hq/vibemachine` → {host, repo}. */
export function parseImage(image) {
  const m = /^([^/]+\.[^/]+|localhost(?::\d+)?|[^/]+:\d+)\/([a-z0-9._/-]+)$/.exec(image ?? '');
  if (!m) throw new Error(`not a registry image without a tag: ${image}`);
  return { host: m[1], repo: m[2] };
}

/** `Bearer realm="…",service="…"` → its parameters (null for anything else). */
function bearerChallenge(header) {
  if (!header || !/^bearer\s/i.test(header)) return null;
  const out = {};
  for (const m of header.slice(7).matchAll(/(\w+)="([^"]*)"/g)) out[m[1].toLowerCase()] = m[2];
  return out.realm ? out : null;
}

/**
 * Copies `<image>:<source>` to `<image>:<tag>` for every tag.
 * @param {{image: string, source: string, tags: string[], commit?: string, user?: string, token?: string,
 *   fetch?: typeof fetch, sleep?: (ms: number) => Promise<unknown>, log?: (line: string) => void}} opts
 * @returns {Promise<{digest: string, tags: string[]}>}
 */
export async function retag({
  image,
  source,
  tags,
  commit = '',
  user = '',
  token = '',
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  log = console.error,
}) {
  if (!source || tags.length === 0) throw new Error('usage: image-retag.mjs <image> <source tag> <tag…>');
  const { host, repo } = parseImage(image);
  // A registry on localhost (a throwaway test registry) speaks plain HTTP.
  const scheme = /^localhost(:\d+)?$/.test(host) ? 'http' : 'https';
  const base = `${scheme}://${host}/v2/${repo}/manifests/`;
  let auth = '';
  // One bearer token for pull and push, from the registry's own challenge (GHCR: ghcr.io/token).
  const call = async (url, init = {}) => {
    const send = () => fetch(url, { ...init, headers: { ...init.headers, ...(auth ? { Authorization: auth } : {}) } });
    let res = await send();
    if (res.status !== 401 || auth) return res;
    const ch = bearerChallenge(res.headers.get('www-authenticate'));
    if (!ch) return res;
    const q = new URL(ch.realm);
    if (ch.service) q.searchParams.set('service', ch.service);
    q.searchParams.set('scope', `repository:${repo}:pull,push`);
    const basic = user && token ? { Authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` } : {};
    const t = await fetch(q.toString(), { headers: basic });
    if (!t.ok) throw new Error(`${host}: no token for ${repo} (HTTP ${t.status}): check the push credentials`);
    const body = await t.json();
    const bearer = body.token ?? body.access_token;
    if (!bearer) throw new Error(`${host}: the token answer for ${repo} has no token`);
    auth = `Bearer ${bearer}`;
    res = await send();
    return res;
  };

  const got = await call(base + source, { headers: { Accept: INDEX_TYPES.join(', ') } });
  if (got.status === 404) {
    throw new Error(
      `${image}:${source} does not exist: the commit was never published by a main push (images.yml), so there is no tested build to release — promote the commit to main first`,
    );
  }
  if (!got.ok) throw new Error(`${image}:${source}: HTTP ${got.status}`);
  const bytes = Buffer.from(await got.arrayBuffer());
  const type = (got.headers.get('content-type') ?? '').split(';')[0].trim();
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const said = got.headers.get('docker-content-digest');
  if (said && said !== digest)
    throw new Error(`${image}:${source}: the registry says ${said}, the bytes are ${digest}`);
  if (!INDEX_TYPES.includes(type)) throw new Error(`${image}:${source} is no multi-arch index (${type || 'no type'})`);
  const index = JSON.parse(bytes.toString('utf8'));
  const arches = new Set(
    (index.manifests ?? []).filter((m) => m.platform?.os === 'linux').map((m) => m.platform.architecture),
  );
  const missing = PLATFORMS.filter((a) => !arches.has(a));
  if (missing.length) throw new Error(`${image}:${source} has no linux/${missing.join(', linux/')} image`);
  const revision = index.annotations?.['org.opencontainers.image.revision'];
  if (commit && revision && revision !== commit) {
    throw new Error(`${image}:${source} was built from ${revision}, not ${commit}`);
  }

  for (const tag of tags) {
    const put = await call(base + tag, { method: 'PUT', headers: { 'Content-Type': type }, body: bytes });
    if (!put.ok)
      throw new Error(`${image}:${tag}: push refused (HTTP ${put.status}): ${(await put.text()).slice(0, 300)}`);
    for (let attempt = 1; ; attempt++) {
      const back = await call(base + tag, { method: 'HEAD', headers: { Accept: INDEX_TYPES.join(', ') } });
      const now = back.ok ? (back.headers.get('docker-content-digest') ?? 'no digest') : `HTTP ${back.status}`;
      const nowType = (back.headers.get('content-type') ?? '').split(';')[0].trim() || 'no type';
      log(`${image}:${tag} read ${attempt}/${VERIFY_ATTEMPTS}: ${now} (${nowType}), expected ${digest} (${type})`);
      if (now === digest) break;
      if (attempt >= VERIFY_ATTEMPTS) {
        throw new Error(`${image}:${tag} is ${now} after the copy, not ${digest} (${VERIFY_ATTEMPTS} reads)`);
      }
      await sleep(VERIFY_DELAY_MS);
    }
  }
  return { digest, tags };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--commit');
  const commit = at >= 0 ? (args.splice(at, 2)[1] ?? '') : '';
  const [image, source, ...tags] = args;
  try {
    const out = await retag({
      image,
      source,
      tags,
      commit,
      user: process.env.VIBEM_RETAG_USER ?? '',
      token: process.env.VIBEM_RETAG_TOKEN ?? '',
    });
    for (const t of out.tags) console.log(`${image}:${t} = ${image}:${source} (${out.digest})`);
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
}
