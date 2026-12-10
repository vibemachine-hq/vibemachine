/** Types of scripts/vitest-sequencer.mjs (task VM-1490). */
import { BaseSequencer } from 'vitest/node';

export const KNOWN_SLOW: string[];
export function slowRank(file: string): number;
export function slowFirst<T>(files: T[], pathOf: (f: T) => string, projectOf: (f: T) => string): T[];
export function testChunks(files: string[], size: number, seed: number | undefined): string[][];
export function shuffleSeed(env?: Record<string, string | undefined>): number | undefined;
export function shuffled<T>(items: T[], seed: number): T[];
export function chunkFiles(env?: Record<string, string | undefined>): number;
export default class SlowFirstSequencer extends BaseSequencer {}
