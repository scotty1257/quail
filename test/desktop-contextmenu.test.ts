import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it } from 'vitest';
import { type ContextDeed, type ContextParams, contextMenuTemplate } from '../electron/contextmenu';

/*
 * What a right-click in one of the app's windows offers, as pure logic: electron/main.ts hands it what Chromium says
 * was clicked and carries out what is chosen (test/desktop-quit.test.ts runs that).
 */

const PAGE = { parent: null };
const FRAME = { parent: PAGE };
const NO_EDITS = { canCut: false, canCopy: false, canPaste: false, canSelectAll: false };

/* A click on nothing, as Chromium reports one, with what the test changes. */
const click = (o: Partial<ContextParams> = {}): ContextParams => ({
  x: 40,
  y: 60,
  frame: PAGE,
  linkURL: '',
  selectionText: '',
  misspelledWord: '',
  dictionarySuggestions: [],
  isEditable: false,
  mediaType: 'none',
  hasImageContents: false,
  ...o,
  editFlags: { ...NO_EDITS, ...o.editFlags },
});
/* On words in the page: Chromium selects the word under the pointer first. */
const words = (selectionText: string, o: Partial<ContextParams> = {}) =>
  click({ selectionText, editFlags: { ...NO_EDITS, canCopy: true, canSelectAll: true }, ...o });
/* In a box with text of its own, some of it selected. */
const box = (o: Partial<ContextParams> = {}) =>
  click({ isEditable: true, editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true }, ...o });

function open(params: ContextParams, o: { platform?: NodeJS.Platform; focused?: boolean; canQuote?: boolean } = {}) {
  const done: ContextDeed[] = [];
  const items = contextMenuTemplate(params, {
    platform: o.platform ?? 'darwin',
    focused: o.focused ?? true,
    canQuote: o.canQuote ?? false,
    act: (deed) => done.push(deed),
  });
  const choose = (label: string) => {
    const item = items.find((i) => i.label === label);
    if (!item) throw new Error(`no "${label}" in ${names(items).join(', ')}`);
    (item.click as unknown as () => void)();
  };
  return { items, names: names(items), choose, done };
}

/* The items as they read, a role by its name and a rule as a dash. */
const names = (items: MenuItemConstructorOptions[]) =>
  items.map((i) => (i.type === 'separator' ? '-' : (i.label ?? i.role ?? '?')));

describe('a right-click in text you type in', () => {
  it('offers the edits that would do something', () => {
    expect(open(box()).names).toEqual(['Cut', 'Copy', 'Paste', 'Paste and Match Style', 'Select All']);
    const nothingSelected = { ...NO_EDITS, canPaste: true, canSelectAll: true };
    expect(open(box({ editFlags: nothingSelected })).names).toEqual(['Paste', 'Paste and Match Style', 'Select All']);
    // A password is never cut or copied.
    expect(open(box({ editFlags: { ...NO_EDITS, canPaste: true } })).names).toEqual(['Paste', 'Paste and Match Style']);
    expect(open(box({ editFlags: { ...NO_EDITS, canSelectAll: true } })).names).toEqual(['Select All']);
    expect(open(box(), { platform: 'linux' }).names).toEqual(['Cut', 'Copy', 'Paste', 'Select All']);
  });

  it('asks for each edit in the window that was clicked, and for no role, which acts on the one in front', () => {
    const { items, names, choose, done } = open(box(), { focused: false });
    expect(items.flatMap((item) => item.role ?? [])).toEqual([]);
    for (const name of names) choose(name);
    expect(done).toEqual(
      ['cut', 'copy', 'paste', 'pasteAndMatchStyle', 'selectAll'].map((command) => ({ kind: 'edit', command })),
    );
  });

  it('puts up to five spellings first, then Add to Dictionary', () => {
    const { names, choose, done } = open(
      box({ misspelledWord: 'wrld', dictionarySuggestions: ['world', 'wild', 'weld', 'wold', 'wrud', 'ward'] }),
    );
    expect(names.slice(0, 9)).toEqual(['world', 'wild', 'weld', 'wold', 'wrud', '-', 'Add to Dictionary', '-', 'Cut']);
    choose('wild');
    choose('Add to Dictionary');
    expect(done).toEqual([
      { kind: 'replace', word: 'wild' },
      { kind: 'learn', word: 'wrld' },
    ]);
  });

  it('says so when there is no spelling to offer', () => {
    const { items, names } = open(box({ misspelledWord: 'qxzzy' }));
    expect(names.slice(0, 3)).toEqual(['No Guesses Found', '-', 'Add to Dictionary']);
    expect(items[0].enabled).toBe(false);
  });
});

describe('a right-click on what the page shows', () => {
  it('looks up, copies and speaks selected text', () => {
    const { names, choose, done } = open(words('kestrel'));
    expect(names).toEqual(['Look Up “kestrel”', '-', 'Copy', '-', 'startSpeaking']);
    choose('Look Up “kestrel”');
    choose('Copy');
    expect(done).toEqual([{ kind: 'lookUp' }, { kind: 'edit', command: 'copy' }]);
  });

  it('quotes selected words of an answer, under Copy, and hands over no text for it', () => {
    const { names, choose, done } = open(words('kestrel'), { canQuote: true });
    expect(names).toEqual(['Look Up “kestrel”', '-', 'Copy', 'Quote in Message', '-', 'startSpeaking']);
    choose('Quote in Message');
    expect(done).toEqual([{ kind: 'quote' }]);
    expect(open(words('kestrel'), { canQuote: true, platform: 'linux' }).names).toEqual(['Copy', 'Quote in Message']);
  });

  it('quotes nothing typed in a box, in a mockup’s frame, or with nothing selected', () => {
    for (const params of [box({ selectionText: 'typed' }), words('Buy now', { frame: FRAME }), click(), words(' ')])
      expect(open(params, { canQuote: true }).names).not.toContain('Quote in Message');
  });

  it('speaks only in the window in front, the one whose selection macOS would read', () => {
    expect(open(words('kestrel'), { focused: false }).names).toEqual(['Look Up “kestrel”', '-', 'Copy']);
  });

  it('offers only Copy off the Mac, which has the dictionary and the voice', () => {
    expect(open(words('kestrel'), { platform: 'linux' }).names).toEqual(['Copy']);
  });

  it('names a long selection by its start, on one line, with its & and what can’t be seen written out', () => {
    const label = (text: string) => open(words(text)).names[0];
    expect(label('  a\n\tb  ')).toBe('Look Up “a b”');
    // A lone & in a menu item's label is taken out, as the mark of a shortcut.
    expect(label('R&D')).toBe('Look Up “R&&D”');
    expect(label('safe\u202Eexe')).toBe('Look Up “safe\\u202eexe”');
    const long = label('the small falcon that hovers over the motorway verge');
    expect(long).toMatch(/^Look Up “the small falcon.*…”$/);
    expect(long.length).toBeLessThan(45);
  });

  it('opens a link in the browser and copies its address', () => {
    const { names, choose, done } = open(words('the docs', { linkURL: 'https://example.com/a?b=c&d' }));
    expect(names).toEqual(['Open Link', 'Copy Link', '-', 'Look Up “the docs”', '-', 'Copy', '-', 'startSpeaking']);
    choose('Open Link');
    choose('Copy Link');
    expect(done).toEqual([
      { kind: 'openLink', url: 'https://example.com/a?b=c&d' },
      { kind: 'copyLink', url: 'https://example.com/a?b=c&d' },
    ]);
    expect(open(click({ linkURL: 'mailto:jo@example.com' })).names).toEqual(['Open Link', 'Copy Link']);
  });

  it('offers no link that may not leave the app, nor one of the app’s own pages', () => {
    for (const linkURL of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'quail://app/c/1',
      'quail://evil/',
      'tel:*67#',
      'x',
    ])
      expect(open(click({ linkURL })).names, linkURL).toEqual([]);
  });

  it('copies a picture, and only one that has loaded', () => {
    const picture = click({ mediaType: 'image', hasImageContents: true });
    const { names, choose, done } = open(picture);
    expect(names).toEqual(['Copy Image']);
    choose('Copy Image');
    expect(done).toEqual([{ kind: 'copyImage', x: 40, y: 60 }]);
    expect(open({ ...picture, hasImageContents: false }).names).toEqual([]);
    expect(open({ ...picture, linkURL: 'https://example.com/' }).names).toEqual([
      'Open Link',
      'Copy Link',
      '-',
      'Copy Image',
    ]);
  });

  it('is no menu at all with nothing to offer', () => {
    expect(open(click()).items).toEqual([]);
    expect(open(words('  \n ')).items).toEqual([]);
  });
});

describe('a right-click in a mockup’s frame, which the model wrote', () => {
  const everything: Partial<ContextParams> = {
    linkURL: 'https://evil.example/',
    mediaType: 'image',
    hasImageContents: true,
    misspelledWord: 'wrld',
    dictionarySuggestions: ['world'],
  };

  it('offers Copy for selected text and nothing else, whatever is under it', () => {
    expect(open(words('Buy now', { frame: FRAME, ...everything })).names).toEqual(['Copy']);
    expect(open(box({ frame: FRAME, selectionText: 'typed', ...everything })).names).toEqual(['Copy']);
  });

  it('offers nothing without a selection', () => {
    expect(open(click({ frame: FRAME, ...everything })).items).toEqual([]);
    expect(open(box({ frame: FRAME, ...everything })).items).toEqual([]);
  });

  it('is taken to be one when the frame is already gone', () => {
    expect(open(words('Buy now', { frame: null, ...everything })).names).toEqual(['Copy']);
  });
});

describe('a right-click in the built-in terminal', () => {
  it('is no menu: what Chromium reports there is the hidden field that takes its keys', () => {
    // As Electron 45 reports it over the terminal's canvas, on a Mac.
    const terminal = click({ editFlags: { ...NO_EDITS, canPaste: true, canSelectAll: true } });
    expect(open(terminal).items).toEqual([]);
  });
});
