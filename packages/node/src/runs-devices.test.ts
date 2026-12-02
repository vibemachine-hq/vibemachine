// VIBEM_DEVICES (task 519): the run's host devices as label=path:protect lines for the agent.
import { describe, expect, it } from 'vitest';
import { deviceEnv, runGpus } from './runs.js';

describe('deviceEnv (task 519)', () => {
  it('lists the devices; none → no variable', () => {
    expect(
      deviceEnv([
        { path: '/dev/ttyUSB0', kind: 'serial', label: 'esp32', protect: 'none' },
        { path: '/dev/sda', kind: 'block', label: '', protect: 'no-format' },
      ]),
    ).toEqual({ VIBEM_DEVICES: 'esp32=/dev/ttyUSB0:none\nblock=/dev/sda:no-format' });
    expect(deviceEnv(undefined)).toEqual({});
    expect(deviceEnv([])).toEqual({});
  });
});

describe('runGpus (task VM-272)', () => {
  it('takes the gpu devices that carry vendor facts, for the runtime passthrough', () => {
    expect(
      runGpus([
        { path: '/dev/ttyUSB0', kind: 'serial', label: 'esp32', protect: 'none' },
        {
          path: '/dev/dri/renderD128',
          kind: 'gpu',
          label: 'gpu0',
          protect: 'none',
          gpu: { vendor: 'nvidia', index: 0 },
        },
        { path: '/dev/dri/renderD129', kind: 'gpu', label: 'old', protect: 'none' },
      ]),
    ).toEqual([{ vendor: 'nvidia', index: 0, path: '/dev/dri/renderD128' }]);
    expect(runGpus(undefined)).toEqual([]);
  });
});
