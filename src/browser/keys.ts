import { parseKeyCombo } from '../screen/keys';

/** A key as Chrome's Input.dispatchKeyEvent takes it. */
export interface PageKey {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  /** What the key types, when it types something. */
  text?: string;
  /** The editor command a Mac's shortcut stands for, which Chrome doesn't work out by itself. */
  commands?: string[];
}

/** The named keys: what a page's script reads, the key's place on the keyboard, its Windows code, what it types. */
const NAMED: Record<string, [key: string, code: string, vk: number, text?: string]> = {
  return: ['Enter', 'Enter', 13, '\r'],
  enter: ['Enter', 'Enter', 13, '\r'],
  tab: ['Tab', 'Tab', 9],
  space: [' ', 'Space', 32, ' '],
  delete: ['Backspace', 'Backspace', 8],
  backspace: ['Backspace', 'Backspace', 8],
  forwarddelete: ['Delete', 'Delete', 46],
  esc: ['Escape', 'Escape', 27],
  escape: ['Escape', 'Escape', 27],
  home: ['Home', 'Home', 36],
  end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33],
  pagedown: ['PageDown', 'PageDown', 34],
  left: ['ArrowLeft', 'ArrowLeft', 37],
  up: ['ArrowUp', 'ArrowUp', 38],
  right: ['ArrowRight', 'ArrowRight', 39],
  down: ['ArrowDown', 'ArrowDown', 40],
};

const PUNCTUATION: Record<string, [code: string, vk: number, shifted: string]> = {
  '=': ['Equal', 187, '+'],
  '-': ['Minus', 189, '_'],
  ']': ['BracketRight', 221, '}'],
  '[': ['BracketLeft', 219, '{'],
  "'": ['Quote', 222, '"'],
  ';': ['Semicolon', 186, ':'],
  '\\': ['Backslash', 220, '|'],
  ',': ['Comma', 188, '<'],
  '/': ['Slash', 191, '?'],
  '.': ['Period', 190, '>'],
  '`': ['Backquote', 192, '~'],
};
const SHIFTED_DIGITS = ')!@#$%^&*(';

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;
const MODIFIERS: Record<string, number> = {
  alt: ALT,
  option: ALT,
  opt: ALT,
  ctrl: CTRL,
  control: CTRL,
  cmd: META,
  command: META,
  shift: SHIFT,
  fn: 0,
};

/** The key without its modifiers' effect but shift's: `[key, code, Windows code, what it types]`. */
function plainKey(name: string, shift: boolean): [string, string, number, string?] {
  if (NAMED[name]) return NAMED[name];
  if (/^f\d+$/.test(name)) return [name.toUpperCase(), name.toUpperCase(), 111 + Number(name.slice(1))];
  if (/^[a-z]$/.test(name)) {
    const letter = shift ? name.toUpperCase() : name;
    return [letter, `Key${name.toUpperCase()}`, name.toUpperCase().charCodeAt(0), letter];
  }
  if (/^\d$/.test(name)) {
    const digit = shift ? SHIFTED_DIGITS[Number(name)] : name;
    return [digit, `Digit${name}`, name.charCodeAt(0), digit];
  }
  const [code, vk, shifted] = PUNCTUATION[name];
  const typed = shift ? shifted : name;
  return [typed, code, vk, typed];
}

/**
 * The combination `keys` (`cmd+a`, `return`) as Chrome takes it. Throws as parseKeyCombo does. Only selecting all is
 * given as an editor command: copying and pasting would go through the owner's clipboard.
 */
export function pageKey(keys: string): PageKey {
  const { modifiers: names, key: name } = parseKeyCombo(keys);
  const modifiers = names.reduce((all, m) => all | MODIFIERS[m], 0);
  const [key, code, windowsVirtualKeyCode, typed] = plainKey(name, !!(modifiers & SHIFT));
  const text = modifiers & (CTRL | META | ALT) ? undefined : typed;
  const commands = name === 'a' && modifiers === META ? ['selectAll'] : undefined;
  return { key, code, windowsVirtualKeyCode, modifiers, text, commands };
}
