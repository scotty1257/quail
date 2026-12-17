import { stripVTControlCharacters } from 'node:util';
import type { Message } from 'ollama';
import stringWidth from 'string-width';
import { afterEach, describe, expect, it } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { Source } from '../src/interaction/citations';
import { setLinks } from '../src/links';
import { renderMarkdown } from '../src/ui/markdown';
import { replayItems } from '../src/ui/transcript';

/*
 * Citations in the terminal: where the terminal opens OSC 8 links, an answer's [n] numbers link to their sources;
 * elsewhere the answer reads exactly as it did.
 */

const SOURCES: Source[] = [
  { title: 'Quail facts', url: 'https://birds.example/quail' },
  { title: 'Eggs', url: 'https://eggs.example/a' },
];
const link = (url: string) => `\x1b]8;;${url}\x07`;
const END = '\x1b]8;;\x07';
/** The OSC 8 links in `s`: each as [address, the text it wraps without colour]. */
const linksIn = (s: string) =>
  [...s.matchAll(/\x1b\]8;;([^\x07]+)\x07(.*?)\x1b\]8;;\x07/g)].map((m) => [m[1], stripVTControlCharacters(m[2])]);

afterEach(() => setLinks('off'));

describe('citations in the terminal', () => {
  it('links each number to its source when links are on', () => {
    setLinks('on');
    const out = renderMarkdown('Quail are small [1, 2].', 80, { sources: SOURCES });
    expect(linksIn(out)).toEqual([
      ['https://birds.example/quail', '1'],
      ['https://eggs.example/a', '2'],
    ]);
    expect(stripVTControlCharacters(out)).toBe('Quail are small [1, 2].');
  });

  it('draws the answer exactly as without sources when links are off', () => {
    setLinks('off');
    const text = 'Quail are small [1, 2].';
    expect(renderMarkdown(text, 80, { sources: SOURCES })).toBe(renderMarkdown(text, 80));
  });

  it('leaves code, existing links and numbers with no source alone', () => {
    setLinks('on');
    const text = 'Index `a[1]`, a [page [1]](https://x.example) and [3].\n\n```\nx = a[1];\n```';
    const out = renderMarkdown(text, 80, { sources: SOURCES });
    expect(out).not.toContain(link(SOURCES[0].url));
    expect(out).toBe(renderMarkdown(text, 80));
  });

  it('links citations in list items and table cells', () => {
    setLinks('on');
    const out = renderMarkdown('- item [1]\n\n| a |\n|---|\n| b [2] |', 80, { sources: SOURCES });
    expect(linksIn(out).map(([url]) => url)).toEqual([SOURCES[0].url, SOURCES[1].url]);
  });

  it('wraps a long cited line within the width, every link whole', () => {
    setLinks('on');
    const sentence = 'Quail are small ground-nesting birds of the pheasant family [1].';
    const text = Array.from({ length: 6 }, (_, i) => sentence.replace('[1]', i % 2 ? '[1, 2]' : '[2]')).join(' ');
    const out = renderMarkdown(text, 40, { sources: SOURCES });
    const lines = out.split('\n');
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      expect(stringWidth(line)).toBeLessThanOrEqual(40);
      // Every link that opens on a line closes on it.
      expect(line.split(END).length - 1, JSON.stringify(line)).toBe(
        (line.match(/\x1b\]8;;[^\x07]+\x07/g) ?? []).length,
      );
    }
    expect(linksIn(out)).toHaveLength(9);
    expect(stripVTControlCharacters(out).replace(/\n/g, ' ')).toBe(text);
  });
});

describe('a reopened conversation in the terminal', () => {
  it('gives an answer the sources of the search before it, and none to the next turn', () => {
    const messages = [
      { role: 'user', content: 'quail?' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'web_search', arguments: { query: 'q' } } }] },
      { role: 'tool', content: '1. Quail facts', tool_name: 'web_search', sources: SOURCES },
      { role: 'assistant', content: 'Small [1].' },
      { role: 'user', content: 'more?' },
      { role: 'assistant', content: 'No [1].' },
    ] as Message[];
    const items = replayItems({ conversation: Conversation.load({ messages }), tools: [] }, 80);
    const answers = items.filter((i) => i.kind === 'md');
    expect(answers.map((a) => (a.kind === 'md' ? a.sources : 'x'))).toEqual([SOURCES, undefined]);
  });
});
