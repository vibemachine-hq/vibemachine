// Test-only node update knobs (task VM-466): refused without VIBEM_TESTING=1; the fake swap records, never the password.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TEST_UPDATE_MARKER, testUpdateKnobs } from './test-update.js';

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('test update knobs (VM-466)', () => {
  it('are refused without VIBEM_TESTING=1 and off by default', () => {
    expect(testUpdateKnobs({ VIBEM_TEST_PROTOCOL: '30' }, '/x')).toBeInstanceOf(Error);
    expect(testUpdateKnobs({ VIBEM_TEST_FAKE_SELF_UPDATE: '1' }, '/x')).toBeInstanceOf(Error);
    const off = testUpdateKnobs({}, '/x');
    expect(off).not.toBeInstanceOf(Error);
    expect((off as Exclude<typeof off, Error>).protocol()).toBeNull();
    expect((off as Exclude<typeof off, Error>).selfUpdate).toBeNull();
  });

  it('claim the old protocol until the fake update recorded its offer (without the password)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-tu-'));
    const k = testUpdateKnobs({ VIBEM_TESTING: '1', VIBEM_TEST_PROTOCOL: '30', VIBEM_TEST_FAKE_SELF_UPDATE: '1' }, dir);
    if (k instanceof Error) throw k;
    expect(k.protocol()).toBe(30);
    const r = await k.selfUpdate!({
      image: 'reg/ns/vibemachine:0.4.0-amd64',
      registry: 'reg',
      username: 'u',
      password: 'secret',
    });
    expect(r.to_image).toBe('reg/ns/vibemachine:0.4.0-amd64');
    const marker = readFileSync(join(dir, TEST_UPDATE_MARKER), 'utf8');
    expect(marker).not.toContain('secret');
    expect(JSON.parse(marker)).toMatchObject({ image: 'reg/ns/vibemachine:0.4.0-amd64', password_set: true });
    expect(k.protocol()).toBeNull();
  });

  it('claim another arch and fake the image build (VM-531)', async () => {
    expect(testUpdateKnobs({ VIBEM_TEST_ARCH: 's390x' }, '/x')).toBeInstanceOf(Error);
    expect(testUpdateKnobs({ VIBEM_TEST_FAKE_IMAGE_BUILD: '1' }, '/x')).toBeInstanceOf(Error);
    expect(testUpdateKnobs({ VIBEM_TESTING: '1', VIBEM_TEST_ARCH: 's390x; rm' }, '/x')).toBeInstanceOf(Error);
    const k = testUpdateKnobs({ VIBEM_TESTING: '1', VIBEM_TEST_ARCH: 's390x', VIBEM_TEST_FAKE_IMAGE_BUILD: '1' }, '/x');
    if (k instanceof Error) throw k;
    expect(k.arch).toBe('s390x');
    const lines: string[] = [];
    const r = await k.imageBuild!({ image: 'reg/ns/vibemachine', version: '0.4.0-3ecb144f', push: true } as never, {
      progress: (_p, l) => lines.push(...l),
      fetchSource: () => Promise.resolve(),
      signal: new AbortController().signal,
    });
    expect(r).toMatchObject({ image: 'reg/ns/vibemachine:0.4.0-3ecb144f-s390x', arch: 's390x', pushed: true });
    expect(lines.join('\n')).toMatch(/fake image build of reg\/ns\/vibemachine:0.4.0-3ecb144f-s390x/);
    const off = testUpdateKnobs({}, '/x');
    if (off instanceof Error) throw off;
    expect(off.arch).toBeNull();
    expect(off.imageBuild).toBeNull();
  });
});
