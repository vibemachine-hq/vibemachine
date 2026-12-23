// UI coverage audit VM-2225: which config keys have a row on which settings page (piece for drive.mjs, sent with do.sh; expert mode).
// Prints one JSON line: { page: [[key, hasEnabledControl], ...] }.
const out = {};
/* global S, go, quiet, ui, log, document -- names drive.mjs gives the piece */
const read = () => S.page.evaluate(() => [...document.querySelectorAll('[data-setting]')].map((e) => [e.getAttribute('data-setting'), !!e.querySelector('input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[role=switch]:not([disabled]),[role=radio]:not([disabled]),button:not([disabled]):not([aria-label^="Help"])')]));
const visit = async (p) => {
  await go(p);
  await quiet();
  for (const b of await S.page.getByTestId('verification-all').all()) await b.click();
  for (const d of await S.page.locator('main details:not([open]) > summary').all()) await d.click().catch(() => {});
  await quiet(1500);
  out[p] = await read();
};
await ui('expert');
const G = ['general?advanced=1', 'general', 'security', 'permissions', 'tools', 'tools?view=nix', 'automations', 'skills', 'prompts', 'rules', 'templates', 'notifications', 'preview', 'secrets', 'tokens', 'updates', 'diagnostics', 'about'];
for (const s of G) await visit(`/settings/${s}`);
for (const t of ['ai', 'git', 'registry', 'notifications', 'trackers', 'deploy', 'mcp', 'secrets']) await visit(`/integrations/${t}`);
for (const s of ['general&advanced=1', 'general', 'integrations', 'mcp', 'skills', 'prompts', 'rules', 'tools', 'registry', 'repos', 'secrets', 'permissions', 'danger']) await visit(`/projects/shop/settings?section=${s}`);
log(JSON.stringify(out));
