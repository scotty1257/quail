import { stripVTControlCharacters } from 'node:util';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { cmdHelp } from '../src/interaction/slash/general';
import { renderMarkdown } from '../src/ui/markdown';
import { Markdown } from '../web/src/markdown';

/** /help as it is written: Markdown that the terminal and the page each draw. */
let help = '';
beforeAll(() => {
  vi.stubEnv('QUAIL_CONFIG_DIR', '/tmp/quail-help/config');
  const say = (text: string) => {
    help = text;
  };
  cmdHelp({ host: { say, commands: () => [['/help', 'what quail can do']] } } as never);
});

/** The page's text, with each piece of code between ‹ and ›, so code that swallows the words after it shows. */
const onPage = () =>
  renderToStaticMarkup(createElement(Markdown, { text: help }))
    .replace(/<code\b[^>]*>/g, '‹')
    .replace(/<\/code>/g, '›')
    .replace(/<[^>]*>/g, '');

describe('/help', () => {
  it('names where your own commands and skills go, with only names and paths as code', () => {
    const text = onPage();
    expect(text).toContain('(use ‹$ARGUMENTS› and ‹!`shell`›).');
    expect(text).toContain('Skills: a folder holding a ‹SKILL.md› in ‹');
    expect(text).toContain('run one as ‹/name [request]›.');
    // No emphasis or code mark is left over as text anywhere in it.
    expect(text.replaceAll('!`shell`', '')).not.toMatch(/`|(^|\s)_|_($|\s)/m);
  });

  it('reads the same in the terminal', () => {
    const text = stripVTControlCharacters(renderMarkdown(help, 2000));
    expect(text).toContain('(use $ARGUMENTS and !`shell`).');
    expect(text).toContain('Skills: a folder holding a SKILL.md in ');
    expect(text.replaceAll('!`shell`', '')).not.toMatch(/`|(^|\s)_|_($|\s)/m);
  });
});
