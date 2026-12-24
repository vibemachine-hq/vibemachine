// A cut list of results says that there are more (VM-2595).
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { expect, it } from 'vitest';
import { SEARCH_LIMIT, SettingsSearch } from './SettingsSearch.js';
import { searchSettings } from './settingsSearchModel.js';

const render = (q: string) =>
  renderToString(
    <StaticRouter location={`/settings?q=${encodeURIComponent(q)}`}>
      <SettingsSearch valueOf={() => undefined} />
    </StaticRouter>,
  );

it('names the number of results it leaves out, and offers them', () => {
  const all = searchSettings('run', () => undefined, Infinity).length;
  expect(all).toBeGreaterThan(SEARCH_LIMIT);
  const cut = render('run');
  expect(cut.match(/<li /g)).toHaveLength(SEARCH_LIMIT);
  expect(cut).toContain(`The first ${SEARCH_LIMIT} of ${all} results.`);
  expect(cut).toContain(`Show all ${all}`);
  expect(render('longest dev phase')).not.toContain('Show all');
});
