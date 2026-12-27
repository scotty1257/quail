import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron';
import { clipToWords } from '../src/interaction/describe';
import { nameInOneLine } from '../src/util/text';
import { linkAction } from './links';

/**
 * The menu a right-click opens in one of the app's windows, as a template built from what Chromium says was clicked.
 * Electron has none of its own. A right-click the page takes for itself (a conversation's row) never gets here: a page
 * that refuses the `contextmenu` event has Chromium report nothing.
 */

/** What is read of a click: Chromium's report, and of its frame only whether another holds it. */
export type ContextParams = Pick<
  ContextMenuParams,
  | 'x'
  | 'y'
  | 'linkURL'
  | 'selectionText'
  | 'misspelledWord'
  | 'dictionarySuggestions'
  | 'isEditable'
  | 'mediaType'
  | 'hasImageContents'
> & {
  frame: { readonly parent: unknown } | null;
  editFlags: Pick<ContextMenuParams['editFlags'], 'canCut' | 'canCopy' | 'canPaste' | 'canSelectAll'>;
};

/** What an item asks of the main process, where no role of Electron's does it. */
export type ContextDeed =
  | { kind: 'replace'; word: string }
  | { kind: 'learn'; word: string }
  | { kind: 'lookUp' }
  | { kind: 'openLink'; url: string }
  | { kind: 'copyLink'; url: string }
  | { kind: 'copyImage'; x: number; y: number };

export interface ContextMenuOptions {
  platform: NodeJS.Platform;
  /** The types of data on the clipboard (ClipboardItem.types), which say what Paste would do. */
  clipboard: readonly string[];
  act: (deed: ContextDeed) => void;
}

type Items = MenuItemConstructorOptions[];

/** How many spellings a misspelled word is offered. */
const MAX_SPELLINGS = 5;

/** What ⌘F last looked for, which Electron lists with the clipboard's types though no Paste gives it. */
const FIND_TEXT = 'electron application/findtext';

/** How much of a selection Look Up names: enough to know it by, in a menu of a usual width. */
const LOOK_UP_CHARS = 25;

/**
 * The items for a click, or none when there is nothing to offer, which is no menu. Text being typed gets its spellings
 * and the edits that would do something; the page's own words, links and pictures get what can be done with them.
 *
 * A frame inside the page is a mockup's, and the model wrote what is in it: there it is Copy for selected text and no
 * more, so nothing the model wrote is ever a link to open, a word to learn or a label here. A frame that is already
 * gone is taken for one.
 */
export function contextMenuTemplate(params: ContextParams, o: ContextMenuOptions): Items {
  if (params.frame?.parent !== null) return copyItems(params);
  if (params.isEditable) return inSections(...spellingSections(params, o), editItems(params, o));
  return inSections(linkItems(params, o), imageItems(params, o), ...selectionSections(params, o));
}

/** The sections that hold something, with a rule between each two. */
const inSections = (...sections: Items[]): Items =>
  sections
    .filter((items) => items.length > 0)
    .flatMap((items, i) => (i > 0 ? [{ type: 'separator' }, ...items] : items));

/** Copy, when there is text to copy. */
const copyItems = ({ selectionText, editFlags }: ContextParams): Items =>
  editFlags.canCopy && selectionText.trim() ? [{ role: 'copy' }] : [];

function spellingSections({ misspelledWord, dictionarySuggestions }: ContextParams, o: ContextMenuOptions): Items[] {
  if (!misspelledWord) return [];
  const spellings = dictionarySuggestions.slice(0, MAX_SPELLINGS).map((word) => ({
    label: asLabel(word),
    click: () => o.act({ kind: 'replace', word }),
  }));
  return [
    spellings.length > 0 ? spellings : [{ label: 'No Guesses Found', enabled: false }],
    [{ label: 'Add to Dictionary', click: () => o.act({ kind: 'learn', word: misspelledWord }) }],
  ];
}

/** The edits that would do something here. Chromium says what the box allows, and not whether there is any to paste. */
function editItems({ editFlags }: ContextParams, { platform, clipboard }: ContextMenuOptions): Items {
  const pastes = editFlags.canPaste && clipboard.some((type) => type !== FIND_TEXT);
  const pastesText = editFlags.canPaste && clipboard.includes('text/plain');
  return [
    ...(editFlags.canCut ? [{ role: 'cut' } as const] : []),
    ...(editFlags.canCopy ? [{ role: 'copy' } as const] : []),
    ...(pastes ? [{ role: 'paste' } as const] : []),
    ...(pastesText && platform === 'darwin' ? [{ role: 'pasteAndMatchStyle' } as const] : []),
    ...(editFlags.canSelectAll ? [{ role: 'selectAll' } as const] : []),
  ];
}

/** Only a link the app may hand to the browser (linkAction): a page of the app's own has no address to use elsewhere. */
function linkItems({ linkURL: url }: ContextParams, o: ContextMenuOptions): Items {
  if (linkAction(url) !== 'external') return [];
  return [
    { label: 'Open Link', click: () => o.act({ kind: 'openLink', url }) },
    { label: 'Copy Link', click: () => o.act({ kind: 'copyLink', url }) },
  ];
}

/** Copy Image, for a picture that has loaded. */
function imageItems({ mediaType, hasImageContents, x, y }: ContextParams, o: ContextMenuOptions): Items {
  if (mediaType !== 'image' || !hasImageContents) return [];
  return [{ label: 'Copy Image', click: () => o.act({ kind: 'copyImage', x, y }) }];
}

/** Look Up, Copy and Start Speaking, as macOS sets them out; the dictionary and the voice are macOS's. */
function selectionSections(params: ContextParams, o: ContextMenuOptions): Items[] {
  const text = params.selectionText.replace(/\s+/g, ' ').trim();
  if (!text) return [];
  if (o.platform !== 'darwin') return [copyItems(params)];
  const lookUp = `Look Up “${asLabel(clipToWords(text, LOOK_UP_CHARS))}”`;
  return [[{ label: lookUp, click: () => o.act({ kind: 'lookUp' }) }], copyItems(params), [{ role: 'startSpeaking' }]];
}

/**
 * Text from outside as a menu item's label: on one line, with what can't be seen written out. Electron takes a lone `&`
 * out of a label, as the mark of the letter that chooses it on Windows and Linux; two of them are drawn as one.
 */
const asLabel = (text: string): string => nameInOneLine(text).replaceAll('&', '&&');
