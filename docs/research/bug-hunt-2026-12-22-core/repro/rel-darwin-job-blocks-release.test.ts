// VM-2222 (core bug hunt 2026-12-22): the macOS bundle jobs of the Images workflow are "waited for, not required" (DECISIONS
// 2026-12-19, VM-2168: "a missing darwin bundle is a warning on the run"; scripts/github-release.sh: "not required"). For a
// vX.Y.Z release the script reads only the conclusion of the whole run, which is `failure` when a macOS runner failed: no
// GitHub Release at all, with the message that its images are missing, although they are published. Expected: the release
// goes out with the Linux bundles and the warning, as a nightly does.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve('scripts/github-release.sh');
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-test-rel-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** `gh` with one Images run of the tag: `failed` names its failed job (the images and Linux bundles are there). */
function release(failed: string | null) {
  const bin = join(dir, 'bin');
  const out = join(dir, 'release');
  mkdirSync(bin);
  mkdirSync(join(out, 'assets'), { recursive: true });
  writeFileSync(join(out, 'notes.md'), 'notes\n');
  for (const f of ['install.sh', 'docker-compose.yml', 'docker-compose.release.yml', 'SHA256SUMS'])
    writeFileSync(join(out, 'assets', f), `${f}\n`);
  const jobs = ['Release vibemachine', 'Release vibemachine-run', 'Native bundles', 'Native bundle darwin (arm64)'];
  writeFileSync(
    join(dir, 'jobs.json'),
    JSON.stringify({ jobs: jobs.map((name) => ({ name, conclusion: name === failed ? 'failure' : 'success' })) }),
  );
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/bash
echo "$*" >>'${dir}/calls'
case "$1 $2" in
  "run list") echo "completed ${failed ? 'failure' : 'success'} https://github.example/runs/7 7" ;;
  "run view") cat '${dir}/jobs.json' ;;
  "run download")
    [[ "$*" == *"-n native-bundles "* ]] && { d="\${@: -1}"; echo linux >"$d/vibemachine-1.2.3-linux-amd64.tar.gz"; exit 0; }
    [ -z '${failed ?? ''}' ] || exit 1
    d="\${@: -1}"; mkdir -p "$d/native-bundles-darwin-arm64"; echo mac >"$d/native-bundles-darwin-arm64/vibemachine-1.2.3-darwin-arm64.tar.gz" ;;
  "release view") exit 1 ;;
esac
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const r = spawnSync('bash', [SCRIPT, out], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      TAG: 'v1.2.3',
      SHA: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      VIBEM_RELEASE_BUNDLES: '1',
    },
  });
  const calls = readFileSync(join(dir, 'calls'), 'utf8');
  return { released: /^release create v1\.2\.3 /m.test(calls), linux: calls.includes('linux-amd64'), log: r.stdout + r.stderr };
}

describe('VM-2222 github-release.sh and the macOS bundle jobs', () => {
  it('control: a green Images run gives the release with the Linux and macOS bundles', () => {
    const r = release(null);
    expect({ released: r.released, linux: r.linux }, r.log).toEqual({ released: true, linux: true });
  });

  it('a failed macOS bundle job does not hold back the release', () => {
    const r = release('Native bundle darwin (arm64)');
    expect({ released: r.released, linux: r.linux }, r.log).toEqual({ released: true, linux: true });
  });
});
