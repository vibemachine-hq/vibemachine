import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RunPlacePills } from './kit.js';

describe('RunPlacePills (task 467)', () => {
  it('host and root badges; nothing for a container run as a user', () => {
    expect(renderToString(<RunPlacePills run={{ runtime: 'docker', as_root: false }} />)).toBe('');
    const html = renderToString(<RunPlacePills run={{ runtime: 'host', as_root: true }} />);
    expect(html).toContain('>host<');
    expect(html).toContain('>root<');
  });
});
