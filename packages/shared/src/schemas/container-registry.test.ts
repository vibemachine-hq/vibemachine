import { describe, expect, it } from 'vitest';
import { publishedImage, registryRunImageRef } from './container-registry.js';

describe('publishedImage (VM-1333)', () => {
  it('recognises images on a registry host', () => {
    expect(publishedImage('ghcr.io/vibemachine-hq/vibemachine:v0.5.0')).toEqual({
      registry: 'ghcr.io',
      name: 'vibemachine',
      tag: 'v0.5.0',
      ref: 'ghcr.io/vibemachine-hq/vibemachine:v0.5.0',
    });
    expect(publishedImage(' registry.example.com:5000/a/b/vibemachine-run:main ')?.registry).toBe(
      'registry.example.com:5000',
    );
    expect(publishedImage('localhost/x/vibemachine:sha-1234abcd')?.tag).toBe('sha-1234abcd');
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
