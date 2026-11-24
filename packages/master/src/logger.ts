import { pino, type DestinationStream, type Logger } from 'pino';
import type { Redactor } from './redact.js';

export interface LoggerOptions {
  level: string;
  redactor: Redactor;
  /** Destination for tests; defaults to stdout. */
  destination?: DestinationStream;
}

/** JSON logger (pino) whose every argument passes through the redactor before it is serialised. */
export function createLogger({ level, redactor, destination }: LoggerOptions): Logger {
  const options = {
    level,
    base: { svc: 'vibem-master' },
    timestamp: pino.stdTimeFunctions.isoTime,
    hooks: {
      logMethod(this: Logger, args: Parameters<Logger['info']>, method: (...a: unknown[]) => void) {
        method.apply(
          this,
          args.map((a) => redactor.redact(a)),
        );
      },
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
