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

/**
 * An edit, by the name of the clicked page's own method for it. Electron's roles of the same names act on the window in
 * front, and a right-click leaves a window that is behind where it is: Paste would land in the other one's box.
 */
type EditCommand = 'cut' | 'copy' | 'paste' | 'pasteAndMatchStyle' | 'selectAll';

/** What an item asks of the main process, for the page that was clicked. */
export type ContextDeed =
  | { kind: 'edit'; command: EditCommand }
  | { kind: 'replace'; word: string }
  | { kind: 'learn'; word: string }
  | { kind: 'lookUp' }
  | { kind: 'openLink'; url: string }
  | { kind: 'copyLink'; url: string }
  | { kind: 'copyImage'; x: number; y: number }
  /** The page quotes its own selection: nothing it holds goes by way of the app. */
  | { kind: 'quote' };

export interface ContextMenuOptions {
  platform: NodeJS.Platform;
  /** Whether the clicked window is the one in front, the only one whose selection macOS reads aloud. */
  focused: boolean;
  /** Whether the clicked page says that what is selected in it can be quoted in its message box. */
  canQuote: boolean;
  act: (deed: ContextDeed) => void;
}

type Items = MenuItemConstructorOptions[];

/** How many spellings a misspelled word is offered. */
const MAX_SPELLINGS = 5;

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
  if (params.frame?.parent !== null) return copyItems(params, o);
  if (params.isEditable) return inSections(...spellingSections(params, o), editItems(params, o));
  return inSections(linkItems(params, o), imageItems(params, o), ...selectionSections(params, o));
}

/** The sections that hold something, with a rule between each two. */
const inSections = (...sections: Items[]): Items =>
  sections
    .filter((items) => items.length > 0)
    .flatMap((items, i) => (i > 0 ? [{ type: 'separator' }, ...items] : items));

const editItem = (label: string, command: EditCommand, o: ContextMenuOptions): MenuItemConstructorOptions => ({
  label,
  click: () => o.act({ kind: 'edit', command }),
});

/** Copy, when there is text to copy. */
const copyItems = ({ selectionText, editFlags }: ContextParams, o: ContextMenuOptions): Items =>
  editFlags.canCopy && selectionText.trim() ? [editItem('Copy', 'copy', o)] : [];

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

/**
 * The edits the box allows. Paste is there with nothing to paste too: finding out reads the clipboard, and macOS asks
 * the owner before an app reads what another app copied.
 */
function editItems({ editFlags }: ContextParams, o: ContextMenuOptions): Items {
  return [
    ...(editFlags.canCut ? [editItem('Cut', 'cut', o)] : []),
    ...(editFlags.canCopy ? [editItem('Copy', 'copy', o)] : []),
    ...(editFlags.canPaste ? [editItem('Paste', 'paste', o)] : []),
    ...(editFlags.canPaste && o.platform === 'darwin'
      ? [editItem('Paste and Match Style', 'pasteAndMatchStyle', o)]
      : []),
    ...(editFlags.canSelectAll ? [editItem('Select All', 'selectAll', o)] : []),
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

/**
 * Look Up, Copy and Start Speaking, as macOS sets them out; the dictionary and the voice are macOS's. Quote in Message
 * is quail's own, and stands by Copy. Speaking is a role of Electron's alone, so it is offered only where that role
 * finds these words.
 */
function selectionSections(params: ContextParams, o: ContextMenuOptions): Items[] {
  const text = params.selectionText.replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const quote: Items = o.canQuote ? [{ label: 'Quote in Message', click: () => o.act({ kind: 'quote' }) }] : [];
  const taking = [...copyItems(params, o), ...quote];
  if (o.platform !== 'darwin') return [taking];
  const lookUp = `Look Up “${asLabel(clipToWords(text, LOOK_UP_CHARS))}”`;
  return [
    [{ label: lookUp, click: () => o.act({ kind: 'lookUp' }) }],
    taking,
    o.focused ? [{ role: 'startSpeaking' }] : [],
  ];
}

/**
 * Text from outside as a menu item's label: on one line, with what can't be seen written out. Electron takes a lone `&`
 * out of a label, as the mark of the letter that chooses it on Windows and Linux; two of them are drawn as one.
 */
export const asLabel = (text: string): string => nameInOneLine(text).replaceAll('&', '&&');
