import { monotonicFactory } from 'ulid';

/** Generates ULIDs; monotonic within the same millisecond so ids created in a burst still sort by creation. */
export type IdGenerator = () => string;

export function createIdGenerator(now: () => number = Date.now): IdGenerator {
  const next = monotonicFactory();
  return () => next(now());
}

/** Process-wide default generator. */
export const newId: IdGenerator = createIdGenerator();
