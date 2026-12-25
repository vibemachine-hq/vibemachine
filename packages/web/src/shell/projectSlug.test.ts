import { describe, expect, it } from 'vitest';
import { projectSlugOf } from './projectSlug.js';

describe('projectSlugOf', () => {
  it('decodes the slug; a cut-off percent sequence does not throw (VM-2566)', () => {
    expect(projectSlugOf('/projects/shop/board')).toBe('shop');
    expect(projectSlugOf('/projects/a%20b')).toBe('a b');
    expect(projectSlugOf('/projects/%E0%A4%A/board')).toBe('%E0%A4%A');
    expect(projectSlugOf('/projects')).toBeNull();
    expect(projectSlugOf('/nodes/pi')).toBeNull();
  });
});
