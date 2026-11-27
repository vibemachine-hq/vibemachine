import { describe, expect, it } from 'vitest';
import { checkLicenses, flatten, isAccepted, parseSpdx } from './license-check.mjs';

const policy = {
  allowed: ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD'],
  alsoPermissive: ['BlueOak-1.0.0'],
  devOnlyExceptions: { lightningcss: 'build-time only', 'evil-gpl': 'cannot be excepted' },
};
const ok = new Set(policy.allowed);

describe('license check', () => {
  it('parses SPDX expressions', () => {
    expect(parseSpdx('(MIT OR Apache-2.0)')).toEqual([['MIT'], ['Apache-2.0']]);
    expect(parseSpdx('MIT AND CC-BY-3.0')).toEqual([['MIT', 'CC-BY-3.0']]);
    expect(parseSpdx('Apache-2.0 WITH LLVM-exception')).toEqual([['Apache-2.0']]);
  });

  it('accepts permissive alternatives', () => {
    expect(isAccepted('MIT', ok)).toBe(true);
    expect(isAccepted('(GPL-3.0 OR MIT)', ok)).toBe(true);
    expect(isAccepted('MIT AND GPL-2.0', ok)).toBe(false);
    expect(isAccepted('UNKNOWN', ok)).toBe(false);
  });

  it('passes a compliant tree', () => {
    const prod = [{ name: 'react', license: 'MIT' }];
    const all = [
      ...prod,
      { name: 'minimatch', license: 'BlueOak-1.0.0' },
      { name: 'lightningcss', license: 'MPL-2.0' },
    ];
    expect(checkLicenses({ prod, all, policy })).toEqual([]);
  });

  it('fails on GPL and AGPL dependencies', () => {
    const prod = [{ name: 'gpl-lib', license: 'GPL-3.0-only', versions: ['1.0.0'] }];
    const all = [...prod, { name: 'agpl-tool', license: 'AGPL-3.0', versions: ['2.0.0'] }];
    expect(checkLicenses({ prod, all, policy })).toEqual([
      'gpl-lib 1.0.0: GPL-3.0-only (production)',
      'agpl-tool 2.0.0: AGPL-3.0 (dev)',
    ]);
  });

  it('never lets a dev exception cover strong copyleft or production deps', () => {
    expect(checkLicenses({ prod: [], all: [{ name: 'evil-gpl', license: 'GPL-2.0' }], policy })).toHaveLength(1);
    const prodMpl = [{ name: 'lightningcss', license: 'MPL-2.0' }];
    expect(checkLicenses({ prod: prodMpl, all: prodMpl, policy })).toHaveLength(1);
  });

  it('accepts OFL-1.1 only for listed font packages (decision 62)', () => {
    const fontPolicy = { ...policy, fontAssets: { '@fontsource-variable/inter': 'font files' } };
    const font = [{ name: '@fontsource-variable/inter', license: 'OFL-1.1' }];
    expect(checkLicenses({ prod: font, all: font, policy: fontPolicy })).toEqual([]);
    const other = [{ name: 'some-lib', license: 'OFL-1.1' }];
    expect(checkLicenses({ prod: other, all: other, policy: fontPolicy })).toHaveLength(1);
    const gplFont = [{ name: '@fontsource-variable/inter', license: 'GPL-3.0' }];
    expect(checkLicenses({ prod: gplFont, all: gplFont, policy: fontPolicy })).toHaveLength(1);
  });

  it('flattens pnpm output', () => {
    expect(flatten({ MIT: [{ name: 'a', license: 'MIT' }], ISC: [{ name: 'b' }] })).toEqual([
      { name: 'a', license: 'MIT' },
      { name: 'b', license: 'ISC' },
    ]);
  });
});
