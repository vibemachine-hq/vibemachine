import { describe, expect, it } from 'vitest';
import { imageMatchesRef, imageTag, publishedImage, registryRunImageRef } from './container-registry.js';

const DIGEST = 'a'.repeat(64);

describe('imageTag (VM-62)', () => {
  it('reads the tag, also of a reference pinned by digest', () => {
    expect(imageTag('ghcr.io/vibemachine-hq/vibemachine:v0.5.0')).toBe('v0.5.0');
    expect(imageTag(`ghcr.io/vibemachine-hq/vibemachine:v0.5.0@sha256:${DIGEST}`)).toBe('v0.5.0');
    expect(imageTag('localhost:5000/vibemachine:dev')).toBe('dev');
    expect(imageTag('vibemachine:deploy-0123456789ab')).toBe('deploy-0123456789ab');
    for (const image of [null, undefined, '', 'vibemachine', 'localhost:5000/vibemachine', `x/y@sha256:${DIGEST}`]) {
      expect(imageTag(image)).toBeNull();
    }
  });
});

describe('publishedImage (VM-1333)', () => {
  it('recognises images on a registry host', () => {
    expect(publishedImage('ghcr.io/vibemachine-hq/vibemachine:v0.5.0')).toEqual({
      registry: 'ghcr.io',
      name: 'vibemachine',
      tag: 'v0.5.0',
      ref: 'ghcr.io/vibemachine-hq/vibemachine:v0.5.0',
      digest: null,
    });
    expect(publishedImage(' registry.example.com:5000/a/b/vibemachine-run:main ')?.registry).toBe(
      'registry.example.com:5000',
    );
    expect(publishedImage('localhost/x/vibemachine:sha-1234abcd')?.tag).toBe('sha-1234abcd');
  });

  it('keeps tag and digest of a release pinned by digest (VM-62)', () => {
    const ref = `ghcr.io/vibemachine-hq/vibemachine:v0.5.0@sha256:${DIGEST}`;
    expect(publishedImage(ref)).toEqual({
      registry: 'ghcr.io',
      name: 'vibemachine',
      tag: 'v0.5.0',
      ref,
      digest: `sha256:${DIGEST}`,
    });
  });

  it('refuses local names, missing tags and digests', () => {
    for (const image of [
      null,
      undefined,
      '',
      'vibemachine:dev',
      'vibemachine-run:prod-0123456789ab',
      'library/vibemachine:1',
      'ghcr.io/vibemachine-hq/vibemachine',
      'ghcr.io/vibemachine-hq/vibemachine@sha256:abc',
      `ghcr.io/vibemachine-hq/vibemachine@sha256:${DIGEST}`,
      'ghcr.io/vibemachine-hq/vibemachine:v0.5.0@sha256:abc',
      `vibemachine:dev@sha256:${DIGEST}`,
    ]) {
      expect(publishedImage(image)).toBeNull();
    }
  });

  it('a published run image maps into the platform registry by its last segment', () => {
    expect(
      registryRunImageRef(
        { base_image: '10.0.1.5:3200/vibemachine/base' },
        'ghcr.io/vibemachine-hq/vibemachine-run:v0.5.0',
      ),
    ).toBe('10.0.1.5:3200/vibemachine/vibemachine-run:v0.5.0');
  });
});

describe('imageMatchesRef (VM-1578)', () => {
  const hex = 'f'.repeat(64);
  const pinned = `ghcr.io/x/vibemachine-run:v1.2.3@sha256:${hex}`;
  it('matches a digest-pinned ref by digest, not by tag', () => {
    expect(imageMatchesRef({ tags: [], digests: [`ghcr.io/x/vibemachine-run@sha256:${hex}`] }, pinned)).toBe(true);
    expect(
      imageMatchesRef(
        { tags: ['ghcr.io/x/vibemachine-run:v1.2.3'], digests: [`ghcr.io/x/vibemachine-run@sha256:${'0'.repeat(64)}`] },
        pinned,
      ),
    ).toBe(false);
    expect(imageMatchesRef({ tags: [pinned], digests: [] }, pinned)).toBe(false);
  });
  it('falls back to the tag part without digests (nodes before VM-1578)', () => {
    expect(imageMatchesRef({ tags: ['ghcr.io/x/vibemachine-run:v1.2.3'] }, pinned)).toBe(true);
    expect(imageMatchesRef({ tags: ['ghcr.io/x/vibemachine-run:v1.2.2'] }, pinned)).toBe(false);
  });
  it('matches a plain ref by tag', () => {
    expect(imageMatchesRef({ tags: ['vibemachine-run:prod-abc'], digests: [] }, 'vibemachine-run:prod-abc')).toBe(true);
    expect(imageMatchesRef({ tags: ['vibemachine-run:prod-abc'] }, 'vibemachine-run:prod-abd')).toBe(false);
  });
});
