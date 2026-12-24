// VM-2558: deleting a secret names the projects whose runs get it and needs a tick, as for a named user (VM-2190).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeleteSecretDialog } from './VaultSettings.js';

function render(props: Partial<Parameters<typeof DeleteSecretDialog>[0]>) {
  const html = renderToStaticMarkup(
    <DeleteSecretDialog
      name="SHARED_KEY"
      users={[]}
      projectSlugs={[]}
      pending={false}
      error={null}
      onDelete={() => undefined}
      onClose={() => undefined}
      {...props}
    />,
  );
  return {
    text: html.replace(/<[^>]+>/g, ''),
    tick: html.includes('type="checkbox"'),
    blocked: /<button[^>]* disabled=""/.test(html),
  };
}

describe('DeleteSecretDialog', () => {
  it('names the projects whose runs get the secret and asks for the tick', () => {
    const d = render({ projectSlugs: ['shop', 'sync-music'] });
    expect(d.text).toContain('Runs of shop and sync-music get it as $SHARED_KEY.');
    expect(d.text).not.toContain('Nothing uses this secret');
    expect(d.text).not.toContain('it too');
    expect(d).toMatchObject({ tick: true, blocked: true });
  });

  it("on a project's page says which other projects lose it too", () => {
    const d = render({ projectSlugs: ['shop', 'sync-music'], projectSlug: 'shop' });
    expect(d.text).toContain('not only shop: sync-music loses it too.');
    expect(render({ projectSlugs: ['shop'], projectSlug: 'shop' }).text).not.toContain('it too');
  });

  it('names users and projects together', () => {
    const d = render({ users: ['repo shop/app'], projectSlugs: ['shop'] });
    expect(d.text).toContain('repo shop/app');
    expect(d.text).toContain('Runs of shop get it as $SHARED_KEY.');
    expect(d).toMatchObject({ tick: true, blocked: true });
  });

  it("a project's webhook secret: its webhooks stop until they are installed again, with a tick (VM-2564)", () => {
    const d = render({ name: 'VIBEM_WEBHOOK_01P', webhooksOf: 'shop' });
    expect(d.text).toContain('The webhooks of shop stop working');
    expect(d.text).toContain('press Install webhooks');
    expect(d.text).not.toContain('Nothing uses this secret');
    expect(d).toMatchObject({ tick: true, blocked: true });
  });

  it('a secret nothing gets, and a generated key, need no tick', () => {
    const unused = render({});
    expect(unused.text).toContain('Nothing uses this secret.');
    expect(unused).toMatchObject({ tick: false, blocked: false });
    expect(render({ name: 'VIBEM_VAPID_KEYS', users: ['Web Push'] })).toMatchObject({ tick: false, blocked: false });
  });
});
