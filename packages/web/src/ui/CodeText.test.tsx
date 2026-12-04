import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CodeText, splitInlineCode, splitTimes } from './CodeText.js';

describe('inline code in hints (VM-369)', () => {
  it('splits backtick spans into code; unpaired backticks stay text', () => {
    expect(splitInlineCode('Repos page, or `vibem repo ls` / `vibem repo set <repo> --remote <url>`')).toEqual([
      'Repos page, or ',
      { code: 'vibem repo ls' },
      ' / ',
      { code: 'vibem repo set <repo> --remote <url>' },
    ]);
    expect(splitInlineCode('`sqlite3 vibemachine.db ".backup out.db"`')).toEqual([
      { code: 'sqlite3 vibemachine.db ".backup out.db"' },
    ]);
    expect(splitInlineCode('no code here')).toEqual(['no code here']);
    expect(splitInlineCode('a lone ` stays')).toEqual(['a lone ` stays']);
  });

  it('renders code as mono without backticks', () => {
    const html = renderToString(<CodeText text="run `vibem env show dev -p shop` first" />);
    expect(html).toContain('<code');
    // Each word unbreakable, so the command wraps only at spaces (VM-734); the text itself is unchanged.
    expect(html.replace(/<[^>]+>/g, '')).toContain('vibem env show dev -p shop');
    expect(html).toContain('<span class="whitespace-nowrap">-p</span>');
    expect(html).not.toContain('`');
  });
});

describe('timestamps in server texts (VM-547)', () => {
  const NOW = Date.parse('2026-12-03T01:52:10.419Z');
  it('finds ISO timestamps; other text stays', () => {
    expect(splitTimes('pi is offline (last heartbeat 2026-12-03T01:41:10.419Z)')).toEqual([
      'pi is offline (last heartbeat ',
      { time: '2026-12-03T01:41:10.419Z' },
      ')',
    ]);
    expect(splitTimes('version 2026-12-03 only')).toEqual(['version 2026-12-03 only']);
    expect(splitTimes('2026-13-45T99:99Z bogus')).toEqual(['2026-13-45T99:99Z bogus']);
  });

  it('with times, shows relative time with the local time on hover; without, the text as it is', () => {
    const text = 'pi is offline (last heartbeat 2026-12-03T01:41:10.419Z); run `date -d 2026-12-03T01:41:10Z`';
    const html = renderToString(<CodeText text={text} times now={NOW} />);
    expect(html).toContain('last heartbeat <time dateTime="2026-12-03T01:41:10.419Z" title="');
    expect(html).toContain('>11 min ago</time>)');
    expect(html.replace(/<[^>]+>/g, '')).toContain('date -d 2026-12-03T01:41:10Z');
    // A future time (a certificate's expiry) is the local date, not "just now".
    const cert = renderToString(<CodeText text="expires in 8 d (2026-12-11T00:00:00.000Z)" times now={NOW} />);
    expect(cert).toMatch(/>11 Dec 2026, \d\d:\d\d<\/time>\)/);
    expect(renderToString(<CodeText text={text} />)).toContain('last heartbeat 2026-12-03T01:41:10.419Z)');
  });
});
