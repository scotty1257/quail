import { describe, expect, it } from 'vitest';
import { parseDuckDuckGoLite, webHits } from '../src/tools/web';

describe('search hits', () => {
  it('survives a bad percent sequence in a DuckDuckGo link', () => {
    const html = [
      '<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbad.example%2F%E0%A4%A" class=\'result-link\'>Bad</a>',
      "<td class='result-snippet'>x</td>",
      '<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgood.example%2F" class=\'result-link\'>Good</a>',
      "<td class='result-snippet'>y</td>",
    ].join('\n');
    const hits = parseDuckDuckGoLite(html, 5);
    expect(hits.map((h) => h.url)).toEqual(['https://good.example/']);
  });

  it('keeps only http and https URLs', () => {
    const hits = [
      { title: 'a', url: 'https://ok.example/a', snippet: '' },
      { title: 'b', url: 'not a url', snippet: '' },
      { title: 'c', url: 'javascript:alert(1)', snippet: '' },
      { title: 'd', url: 'http://ok.example/d', snippet: '' },
    ];
    expect(webHits(hits).map((h) => h.title)).toEqual(['a', 'd']);
  });
});
