import { expect, it, vi } from 'vitest';
import { openClean } from './openClean.js';

it('resets the settled mutations of a dialog, not one still running (VM-2996)', () => {
  const failed = { isPending: false, reset: vi.fn() };
  const running = { isPending: true, reset: vi.fn() };
  openClean(failed, running);
  expect(failed.reset).toHaveBeenCalledOnce();
  expect(running.reset).not.toHaveBeenCalled();
});
