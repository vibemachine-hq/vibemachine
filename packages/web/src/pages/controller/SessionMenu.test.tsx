import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SessionMenu } from './SessionMenu.js';

describe('SessionMenu (task VM-967)', () => {
  it('renders one closed menu button, nothing without items', () => {
    expect(renderToString(<SessionMenu items={[]} />)).toBe('');
    const html = renderToString(
      <SessionMenu items={[{ label: 'Sleep', icon: null, hint: 'Frees its node', onSelect: () => undefined }]} />,
    );
    expect(html).toContain('aria-label="Session actions"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    // Closed: the items are not in the page until the button opens the menu.
    expect(html).not.toContain('role="menuitem"');
  });
});
