/**
 * Metrics probe for in-process test nodes (`startLocalNode`, task VM-515): the real probe without the host's heat.
 * Thermal zones, hwmon sensors and `vcgencmd` read as absent, so the heartbeat carries `temperature: null` and
 * `throttling: null` and the placement's thermal guard (capacity.max_temp_c) never refuses a test run because the
 * machine running the tests is hot. Everything else (CPU, RAM, disk, Docker ping, CLIs, accounts) stays real.
 */
import { realProbe, type MetricsProbe } from '@vibem/node';

const HEAT = /^\/sys\/class\/(thermal|hwmon)(\/|$)/;

const absent = (path: string) =>
  Promise.reject(Object.assign(new Error(`ENOENT: ${path} (hidden from test nodes)`), { code: 'ENOENT' }));

export const neutralProbe: MetricsProbe = {
  ...realProbe,
  readFile: (path) => (HEAT.test(path) ? absent(path) : realProbe.readFile(path)),
  readdir: (path) => (HEAT.test(path) ? absent(path) : realProbe.readdir(path)),
  exec: (cmd, args, timeoutMs) =>
    cmd === 'vcgencmd'
      ? Promise.reject(new Error('vcgencmd hidden from test nodes'))
      : realProbe.exec(cmd, args, timeoutMs),
};
