/**
 * A config document that could not be read (VM-2088): the settings sections that describe or edit it say so with
 * Retry instead of showing the platform defaults as the current values.
 */
import { errorMessage } from '../../lib/api.js';
import { Button } from '../controls.js';

export function ConfigLoadError({
  error,
  what = 'the settings',
  retrying = false,
  onRetry,
}: {
  error: unknown;
  /** `the project's settings`, … */
  what?: string;
  retrying?: boolean;
  onRetry: () => void;
}) {
  return (
    <p
      role="alert"
      className="flex flex-wrap items-center gap-2 px-4 py-3 text-[13px] text-red"
      data-testid="config-load-error"
    >
      {`Could not load ${what}: ${errorMessage(error)}`}
      <Button onClick={onRetry} disabled={retrying}>
        {retrying ? 'Retrying…' : 'Retry'}
      </Button>
    </p>
  );
}
