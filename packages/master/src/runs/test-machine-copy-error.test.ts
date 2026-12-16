// Docker's archive errors of a test-machine copy as API errors (VM-2105): `vibem test-machine cp` tells a destination
// directory from a destination file by them. The messages are Docker's own (checked against a real engine).
import { describe, expect, it } from 'vitest';
import { HttpError } from '../errors.js';
import { copyInError } from './test-machines.js';

describe('copyInError (VM-2105)', () => {
  it('a missing path is 404 path_not_found', () => {
    const err = copyInError(
      new Error('archive: Could not find the file /root/nope in container vibem-test-machine-ab12cd34-1'),
      'ab12cd34-1',
      '/root/nope',
    );
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ statusCode: 404, details: { reason: 'path_not_found', path: '/root/nope' } });
  });

  it('a file, or a path through one, is 409 not_a_directory', () => {
    for (const message of ['archive: extraction point is not a directory', 'archive: not a directory']) {
      expect(copyInError(new Error(message), 'ab12cd34-1', '/root/file')).toMatchObject({
        statusCode: 409,
        details: { reason: 'not_a_directory' },
      });
    }
  });

  it('anything else stays as it was', () => {
    const original = new Error('test machine ended before acknowledging the archive chunk');
    expect(copyInError(original, 'ab12cd34-1', '/root')).toBe(original);
  });
});
