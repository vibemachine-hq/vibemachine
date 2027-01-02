// Test devices asked for by their properties (VM-3129): the text form, what fits, and which free device a run gets.
import { describe, expect, it } from 'vitest';
import { pickTestDevices, unmetRequirements, type TestDeviceMatch } from './node-fit.js';
import type { Node } from './schemas/node.js';
import type { TestDevice, TestDeviceFacts } from './schemas/test-device.js';
import { formatDeviceRequirement } from './test-device-text.js';
import { deviceMisfit, parseDeviceRequirement, parseDeviceRequirements } from './test-devices.js';

const USB = '01M8DEVC000000000000000001';
const facts = (f: Partial<TestDeviceFacts>): TestDeviceFacts => ({
  model: null,
  os: 'android',
  os_version: '14',
  api_level: 34,
  arch: 'arm64',
  screen: null,
  battery_percent: null,
  free_mb: null,
  ...f,
});
const device = (name: string, over: Partial<TestDevice> = {}) =>
  ({
    id: name,
    name,
    connection: { type: 'adb_wifi', host: '192.0.2.30', port: 5555 },
    labels: [],
    allowed_projects: ['P'],
    all_projects: false,
    facts: facts({}),
    online: true,
    last_seen_at: null,
    lock_run_id: null,
    owner_use: null,
    ...over,
  }) as unknown as TestDevice;

const pick = (
  all: TestDevice[],
  wants: string,
  more: TestDeviceMatch = {},
  run: string | null = null,
  names: string[] = [],
) => {
  const res = pickTestDevices(all, names, 'P', run, () => true, 0, { match: parseDeviceRequirements(wants), ...more });
  return res.short ?? res.picked.map((d) => d.name);
};
const why = (res: ReturnType<typeof pick>) => ('why' in res ? res.why : '');

describe('the text of a requirement', () => {
  it('reads what it writes, in any order and spelling', () => {
    const r = parseDeviceRequirement('label=Living Room, API >= 30, os=Android, arch=aarch64, version>=13.1, label=tv');
    expect(r).toEqual({
      os: 'android',
      arch: 'arm64',
      min_os_version: '13.1',
      min_api_level: 30,
      labels: ['Living Room', 'tv'],
    });
    const text = formatDeviceRequirement(r);
    expect(text).toBe('os=android, arch=arm64, version>=13.1, api>=30, label=Living Room, label=tv');
    expect(parseDeviceRequirement(text)).toEqual(r);
    expect(parseDeviceRequirements('os=android; label=tv;')).toEqual([{ os: 'android' }, { labels: ['tv'] }]);
  });

  it('says what is wrong', () => {
    for (const [text, error] of [
      ['android', 'use os=, arch=, version>=, api>= or label='],
      ['api=30', 'use os='],
      ['api>=new', 'whole number'],
      ['os=android, os=linux', '"os" is given twice'],
      ['version>=fourteen', 'a version like 14'],
      ['', 'Name at least one property'],
    ] as const)
      expect(() => parseDeviceRequirement(text), text).toThrow(error);
  });
});

describe('what fits', () => {
  it('compares versions by number and never takes the unknown for fitting', () => {
    const fits = (f: TestDeviceFacts | null, text: string) =>
      deviceMisfit({ facts: f, labels: ['TV'] }, parseDeviceRequirement(text));
    expect(fits(facts({}), 'os=android, arch=arm64, api>=34, version>=14, label=tv')).toBeNull();
    expect(fits(facts({ os_version: '9' }), 'version>=10')).toBe('version 9 is below 10');
    expect(
      fits(facts({ os: 'linux', os_version: 'Ubuntu 24.04.1 LTS', api_level: null }), 'version>=24.04'),
    ).toBeNull();
    expect(fits(facts({ os: 'linux', api_level: null }), 'api>=30')).toBe('it has no Android API');
    expect(fits(facts({ api_level: 28 }), 'api>=30')).toBe('API 28 is below 30');
    expect(fits(facts({ arch: null }), 'arch=arm64')).toBe('its architecture is not known yet');
    expect(fits(null, 'os=android')).toBe('its OS is not known yet');
    expect(fits(null, 'label=tv')).toBeNull();
    expect(fits(null, 'label=phone')).toBe('no label phone');
  });
});

describe('the device a run gets', () => {
  const tv = device('TV', { labels: ['tv'] });
  const phone = device('Phone');

  it('one requirement never takes the only device another needs', () => {
    expect(pick([phone, tv], 'os=android; label=tv')).toEqual(['Phone', 'TV']);
    expect(pick([device('A', { labels: ['tv'] }), device('B')], 'os=android; label=tv')).toEqual(['B', 'A']);
    expect(why(pick([tv], 'os=android; label=tv'))).toContain('TV: another requirement of the task needs it');
    // Nor does it count a device the task names.
    expect(pick([tv, phone], 'os=android', {}, null, ['tv'])).toEqual(['TV', 'Phone']);
  });

  it('says for each device why not, busy ones first, and is silent about devices of other projects', () => {
    const res = pick(
      [
        device('Old', { facts: facts({ api_level: 28 }) }),
        device('Busy', { lock_run_id: 'R1' }),
        device('Off', { online: false }),
        device('Mine', { owner_use: { since: '', until: null, note: '' } }),
        device('Secret', { allowed_projects: [] }),
      ],
      'api>=30',
    );
    expect(res).toMatchObject({ label: 'api>=30', reason: 'device_locked', run_id: 'R1' });
    expect(why(res)).toBe(
      'no free device fits (Busy: it is in use by run R1; Off: it is offline (last seen never); Mine: the owner is using it; Old: API 28 is below 30)',
    );
    expect(why(pick([device('Secret', { allowed_projects: [] })], 'api>=30'))).toBe(
      'this project may use no other test device',
    );
  });

  it('an attached device counts on its node only; one on the network is taken first', () => {
    const usb = device('Cable', { connection: { type: 'adb_usb', device_id: USB } });
    expect(pick([usb, phone], 'os=android', { nodeDevices: [{ id: USB }] })).toEqual(['Phone']);
    expect(pick([usb], 'os=android', { nodeDevices: [{ id: USB }] })).toEqual(['Cable']);
    expect(why(pick([usb], 'os=android', { nodeDevices: [] }))).toContain('Cable: it is attached to another node');
  });

  it('a run keeps the device it holds, also when its facts changed since', () => {
    const held = device('Zed', { lock_run_id: 'R1', owner_use: { since: '', until: null, note: '' } });
    expect(pick([phone, held], 'os=android', {}, 'R1')).toEqual(['Zed']);
    const other = { ...held, facts: facts({ os: 'linux' }) };
    expect(pick([phone, other], 'os=android', { keepHeld: true }, 'R1')).toEqual(['Zed']);
    expect(pick([phone, other], 'os=android', {}, 'R1')).toEqual(['Phone']);
  });
});

describe('unmetRequirements with test device requirements', () => {
  const node = (name: string, devices: string[]) =>
    ({
      id: name,
      name,
      arch: 'arm64',
      labels: {},
      taints: [],
      devices: devices.map((id) => ({ id })),
    }) as unknown as Node;
  const unmet = (text: string, all: TestDevice[]) =>
    unmetRequirements({ test_devices: parseDeviceRequirements(text) }, [node('pi', []), node('deck', [USB])], 'P', all);

  it('warns only about what no registered device can be, not about one that is busy now', () => {
    expect(unmet('api>=30', [device('Busy', { lock_run_id: 'R1', online: false })])).toBeNull();
    expect(unmet('api>=35', [device('Phone')])).toEqual([
      { node: 'api>=35', why: 'no free device fits (Phone: API 34 is below 35)' },
    ]);
    expect(unmet('os=android', [device('Cable', { connection: { type: 'node', device_id: USB } })])).toBeNull();
  });
});
