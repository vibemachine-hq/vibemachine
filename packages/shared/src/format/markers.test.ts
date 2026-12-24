import { describe, expect, it } from 'vitest';
import { hideMarkers, packageRequestMarker } from './markers.js';

describe('hideMarkers', () => {
  it.each([
    '<!-- vibem-budget:run|01M8A0000000000000000000AA| -->',
    '<!-- vibem-budget-lifted -->',
    '<!-- vibem-limit:claude:2026-12-01T00:00:00.000Z -->',
    '<!-- vibem-limit-wait 01M8A0000000000000000000AA 01M8A0000000000000000000AB -->',
    '<!-- vibem-episode 2 2026-12-01T00:00:00.000Z - -->',
    packageRequestMarker(['ffmpeg', 'sox']),
  ])('hides %s', (marker) => {
    expect(hideMarkers(`Before.\n\n${marker}\n\nAfter.`)).toBe('Before.\n\nAfter.');
  });

  // VM-2501: these comments are what the item is about.
  it.each([
    'May I delete the line `<!-- prettier-ignore -->` in README.md?',
    'Files open with `<!--`. A: keep it. B: drop all 40 headers. They close with `-->`.',
    'The marker starts with `<!-- vibem-`.\nIt ends with `-->`.',
  ])('keeps %s', (text) => {
    expect(hideMarkers(text)).toBe(text);
    expect(hideMarkers(`${text}\n\n<!-- vibem-budget-lifted -->`)).toBe(text);
  });
});
