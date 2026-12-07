/**
 * Metrics probe for in-process test nodes (`startLocalNode`, task VM-515): the real probe without the host's heat.
 * Thermal zones, hwmon sensors and `vcgencmd` read as absent, so the heartbeat carries `temperature: null` and
 * `throttling: null` and the placement's thermal guard (capacity.max_temp_c) never refuses a test run because the
 * machine running the tests is hot. The 1-minute load reads as 0 (VM-1070): under parallel suites the host's load passes
 * cores × max_load_per_core and placement refused test runs as `overloaded` (VM-1042; placement.test.ts covers that
 * check). Everything else (CPU, RAM, disk, Docker ping, CLIs, accounts) stays real.
 */
import { realProbe, type MetricsProbe } from '@vibem/node';

const HEAT = /^\/sys\/class\/(thermal|hwmon)(\/|$)/;

const absent = (path: string) =>
  Promise.reject(Object.assign(new Error(`ENOENT: ${path} (hidden from test nodes)`), { code: 'ENOENT' }));

export const neutralProbe: MetricsProbe = {
  ...realProbe,
  loadavg: () => [0, 0, 0],
  readFile: (path) => (HEAT.test(path) ? absent(path) : realProbe.readFile(path)),
  readdir: (path) => (HEAT.test(path) ? absent(path) : realProbe.readdir(path)),
  exec: (cmd, args, timeoutMs) =>
    cmd === 'vcgencmd'
      ? Promise.reject(new Error('vcgencmd hidden from test nodes'))
      : realProbe.exec(cmd, args, timeoutMs),
};
