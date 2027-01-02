/**
 * The text form of a test device requirement (VM-3129), without zod: the CLI reads it too (`light.ts`). The master and
 * `parseDeviceRequirement` check the values.
 */
import type { TestDeviceRequirement } from './schemas/test-device.js';

const ARCH: Readonly<Record<string, string>> = { aarch64: 'arm64', x86_64: 'amd64', armv7l: 'arm', armv8l: 'arm' };

/** `aarch64` → `arm64`: as Docker and nodes name it. */
export const archName = (a: string): string => ARCH[a.trim().toLowerCase()] ?? a.trim().toLowerCase();

/** `os=android, arch=arm64, version>=14, api>=30, label=tv`: a requirement as people write and read it (VM-3129). */
export function formatDeviceRequirement(r: TestDeviceRequirement): string {
  return [
    r.os && `os=${r.os}`,
    r.arch && `arch=${archName(r.arch)}`,
    r.min_os_version && `version>=${r.min_os_version}`,
    r.min_api_level && `api>=${r.min_api_level}`,
    ...(r.labels ?? []).map((l) => `label=${l}`),
  ]
    .filter(Boolean)
    .join(', ');
}

/** Whether a text asks for a device by its properties: the name of a test device never holds `=`. */
export const isDeviceRequirement = (text: string): boolean => text.includes('=');

/** Reads {@link formatDeviceRequirement}'s text; an `Error` says what is wrong. The values are not checked yet. */
export function readDeviceRequirement(text: string): TestDeviceRequirement {
  const r: { -readonly [K in keyof TestDeviceRequirement]: TestDeviceRequirement[K] } = {};
  const once = (key: keyof TestDeviceRequirement, word: string) => {
    if (r[key] !== undefined) throw new Error(`"${word}" is given twice`);
  };
  for (const part of text.split(',').map((p) => p.trim())) {
    if (!part) continue;
    const m = /^([a-z]+)\s*(>=|=)\s*(.+)$/i.exec(part);
    const word = m ? `${m[1]!.toLowerCase()}${m[2]}` : '';
    const value = m?.[3]!.trim() ?? '';
    if (word === 'os=') {
      once('os', 'os');
      r.os = value;
    } else if (word === 'arch=') {
      once('arch', 'arch');
      r.arch = archName(value);
    } else if (word === 'version>=') {
      once('min_os_version', 'version');
      r.min_os_version = value;
    } else if (word === 'api>=') {
      once('min_api_level', 'api');
      if (!/^\d+$/.test(value)) throw new Error(`"${part}": the API level is a whole number`);
      r.min_api_level = Number(value);
    } else if (word === 'label=') {
      r.labels = [...(r.labels ?? []), value];
    } else {
      throw new Error(`"${part}": use os=, arch=, version>=, api>= or label=`);
    }
  }
  return r;
}
