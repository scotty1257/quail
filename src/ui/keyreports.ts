/*
 * What the terminal says of a key held down, in terminals that know the kitty keyboard protocol.
 *
 * Only the terminal can tell a late repeat from a new press, and it marks the repeats of Enter and of letters only when
 * it reports every key as an escape code. A quail that is killed hard leaves that on, in a tab whose shell can't read a
 * single letter. So it is on only while a box is open that a key can answer: everywhere else keys come as they always
 * did.
 */

/** Flags of the protocol: Escape and keys with Ctrl or Alt as codes. Ink keeps this on while quail has the terminal. */
const PLAIN = 1;
/** Marks repeats. */
const REPEATS = 2;
/** Every key as a code, with the character that Shift makes of it. */
const FOR_KEYS = PLAIN | REPEATS | 4 | 8;
/** Every key as a code, with the text it types: "@" with Option too. VS Code then marks no repeat of a letter. */
const FOR_TEXT = PLAIN | REPEATS | 8 | 16;

/** The terminal, once it has said that it knows the protocol. */
let terminal: Pick<NodeJS.WriteStream, 'write'> | undefined;
/** Whether another program has the terminal: Ink has taken the flags away, and nothing may put them back. */
let handedOver = false;
/** The open boxes that a key can answer, the last one on top. */
let boxes: AnswerBox[] = [];
/** The flags the terminal was told to use. */
let told = PLAIN;
/** How many answers it still owes: until it has given them all, its keys may be from before it marked repeats. */
let owed = 0;
/** Since when keys have come from it though it owes an answer. */
let owedSince: number | undefined;
/** Whether it let an answer go by unsaid: another terminal than at the start (dtach). No box waits for it again. */
let silent = false;
/** Called when the terminal owes nothing more. */
let settled: (() => void) | undefined;
/** Until when keys may still come as codes, though the last box has closed. */
let codesUntil = Number.NEGATIVE_INFINITY;

/** How long quail believes that something is still to come from the terminal, in ms: longer than one stands still. */
export const OWED_MS = 5000;

/** A box that a key can answer. `typing`: what is typed goes into a text field in it. */
export interface AnswerBox {
  typing: boolean;
}

/** Has the repeats marked while `box` is open. Returns what closes it. */
export function openBox(box: AnswerBox): () => void {
  boxes.push(box);
  tellTerminal();
  return () => {
    boxes = boxes.filter((b) => b !== box);
    tellTerminal();
  };
}

/** Says whether text is typed in an open box from here on. */
export function typesIn(box: AnswerBox, typing: boolean): void {
  box.typing = typing;
  tellTerminal();
}

/**
 * Changes the flags in place (ESC [ =), so that Ink still takes them all away at the end. When repeats are marked from
 * here on it asks which flags are on: the answer comes between the last key sent the old way and the first one sent the
 * new way. It asks nothing when a box closes, as quail may be ending and the shell would get the answer.
 */
function tellTerminal(): void {
  const box = boxes.at(-1);
  const flags = !box ? PLAIN : box.typing ? FOR_TEXT : FOR_KEYS;
  if (!terminal || handedOver || flags === told) return;
  const asks = told === PLAIN && !silent;
  told = flags;
  if (asks) owed++;
  if (!box) codesUntil = performance.now() + OWED_MS;
  owedSince = undefined;
  terminal.write(`\x1b[=${flags}u${asks ? '\x1b[?u' : ''}`);
}

/** How long another program waits for the terminal to say that it reports no more keys, in ms. */
const HAND_OVER_MS = 1000;

/**
 * Another program gets the terminal. Ink takes the flags away first, and nothing is written until takeBack.
 *
 * With a box open it waits until the terminal has stopped reporting keys. Over a slow line the ctrl+z that is let go
 * was still reported, and the shell read it as typed: "5:3u". Undefined when there is nothing to wait for.
 */
export function handOver(): Promise<void> | undefined {
  handedOver = true;
  if (!terminal || told === PLAIN || silent) return void forget();
  owed++;
  terminal.write(`\x1b[=${PLAIN}u\x1b[?u`);
  return new Promise((resolve) => {
    settled = () => {
      clearTimeout(timer);
      settled = undefined;
      forget();
      resolve();
    };
    const timer = setTimeout(settled, HAND_OVER_MS);
  });
}

/** What the terminal was told and what it owes no longer count: it starts again with Ink's flags. */
function forget(): void {
  told = PLAIN;
  owed = 0;
  silent = false;
  codesUntil = Number.NEGATIVE_INFINITY;
}

/** Quail has the terminal again, with Ink's flags. A box that is open now, whenever it opened, gets its own. */
export function takeBack(): void {
  handedOver = false;
  tellTerminal();
}

/**
 * Whether a key read at `now` may be the repeat of one held down without saying so: a box is open, and the terminal sent
 * the key before it had heard of that. However late it comes, it can't answer the box.
 */
export function mayBeRepeat(now: number): boolean {
  if (told === PLAIN || !owed) return false;
  owedSince ??= now;
  if (now - owedSince < OWED_MS) return true;
  // Keys come and the answer doesn't: another terminal than at the start (dtach). From here on the time decides.
  owed = 0;
  silent = true;
  return false;
}

/**
 * A key as the protocol reports it: ESC [ code : shifted ; modifiers : event ; text u, where all but the code may be
 * missing, or the older ESC [ 1 ; modifiers : event A for a key that has one.
 */
const REPORT = /\x1b\[(\d+)(?::(\d*)[\d:]*)?(?:;(\d*)(?::(\d+))?(?:;([\d:]*))?)?([u~A-Z])/g;

/** The event numbers of the protocol. A press has 1, or none. */
const REPEAT = '2';
const RELEASE = '3';

const SHIFT = 1;
const OPTION = 2;
const CAPS_LOCK = 64;
/** The bits for Caps Lock and Num Lock, which are on or off whatever key is pressed. */
const LOCKS = CAPS_LOCK | 128;

/** Shift, Command and the other keys that do nothing alone, by their codes; the lock keys come first. */
const isModifier = (code: number) => (code >= 57358 && code <= 57360) || (code >= 57441 && code <= 57454);

/** The keys that go on sending the byte they always did, unless a modifier is held with them. */
const BYTES: Record<number, string> = { 9: '\t', 13: '\r', 127: '\x7f' };

/** Codes from here on are the protocol's own, for keys with no character and for the number pad. */
const FIRST_KEY_CODE = 57344;
/** The number pad's 0. The other digits follow it. */
const PAD_0 = 57399;

/** The character with this number; none for a control character, or a number that is no character. */
const character = (code: number) =>
  code >= 32 && !(code >= 127 && code < 160) && code <= 0x10ffff ? String.fromCodePoint(code) : '';

/** The characters a report brings as numbers: "104:105" is "hi". */
const reportedText = (numbers: string | undefined) => (numbers ?? '').split(':').map(Number).map(character).join('');

/**
 * Whether a key with these modifiers types nothing, whatever text comes with it: with Ctrl or Command, and with Option
 * as Alt, where the text is the key's own. VS Code sends the text of these too.
 */
function isShortcut(code: number, mods: number, text: string): boolean {
  if (mods & ~(LOCKS | SHIFT | OPTION)) return true;
  return (mods & OPTION) !== 0 && text.toLowerCase() === character(code).toLowerCase();
}

/** What a key without text types: the character Shift makes of it, or its own when nothing but a lock is held. */
function plainText(code: number, mods: number, shifted: string | undefined): string {
  if ((mods & ~LOCKS) === SHIFT && shifted) return character(Number(shifted));
  if (mods & ~LOCKS) return '';
  if (code >= PAD_0 && code <= PAD_0 + 9) return String(code - PAD_0);
  const typed = BYTES[code] ?? (code < FIRST_KEY_CODE ? character(code) : '');
  return mods & CAPS_LOCK ? typed.toUpperCase() : typed;
}

/** A key held down, as a report that Ink reads as a repeat. */
function repeatOf(code: number, mods: number, text: string): string {
  if (!text) return `\x1b[${code};${mods + 1}:${REPEAT}u`;
  // Ink takes Option from the modifiers, though it went into the text: "@" on many keyboards.
  const shift = /^[A-Z]$/.test(text) ? SHIFT : 0;
  const numbers = [...text].map((c) => c.codePointAt(0)).join(':');
  return `\x1b[${text.codePointAt(0)};${shift + 1}:${REPEAT};${numbers}u`;
}

/**
 * Puts the key reports in what is read from the terminal back to the keys quail always read, except that a repeat stays
 * marked as one, which Ink passes on as `eventType`. Keys let go, and Shift by itself, are left out.
 */
export function plainKeys(read: string): string {
  return read.replace(REPORT, (report, number: string, shifted, modifiers, event, numbers, final: string) => {
    if (event === RELEASE) return '';
    if (final !== 'u') return report;
    const code = Number(number);
    if (isModifier(code)) return '';
    const mods = Number(modifiers || 1) - 1;
    const came = reportedText(numbers);
    const typed = came && !isShortcut(code, mods, came) ? came : '';
    if (event === REPEAT) return repeatOf(code, mods, typed || (shifted ? plainText(code, mods, shifted) : ''));
    return typed || plainText(code, mods, shifted) || (came || shifted ? `\x1b[${code};${mods + 1}u` : report);
  });
}

/** The terminal's answer to the question which flags are on. */
const ANSWER = /^\x1b\[\?\d+u/;

/** The terminal has said which flags are on. */
function answered(): void {
  silent = false;
  owed = Math.max(0, owed - 1);
  if (!owed) settled?.();
}

/** A report or an answer cut off at the end of a read. A lone Escape may be the key, so it doesn't wait. */
const CUT_OFF = /\x1b\[(?:\?\d*|\d[\d:;]*)?$/;

/**
 * Wraps stdin.read so that quail reads the keys as it always did. A read is handed on in pieces, parted at the
 * terminal's answers: Ink handles each before it asks for the next, so a key is judged by the flags it was sent under.
 */
function readReports(stdin: NodeJS.ReadStream): void {
  const read = stdin.read.bind(stdin);
  const mayHoldCodes = () => told !== PLAIN || performance.now() < codesUntil;
  let pieces: string[] = [];
  let cutOff = '';
  stdin.read = ((size?: number) => {
    if (!pieces.length) {
      const chunk = read(size) as Buffer | string | null;
      if (typeof chunk !== 'string') return chunk;
      const all = cutOff + chunk;
      cutOff = (mayHoldCodes() && CUT_OFF.exec(all)?.[0]) || '';
      pieces = all.slice(0, all.length - cutOff.length).split(/(?=\x1b\[\?\d+u)/);
    }
    const piece = pieces.shift() ?? '';
    const reported = mayHoldCodes();
    if (ANSWER.test(piece)) answered();
    const keys = piece.replace(ANSWER, '');
    return reported ? plainKeys(keys) : keys;
  }) as typeof stdin.read;
}

/** What a terminal says at the start: that it knows the protocol (ESC [ ? 0 u), and its kind (ESC [ ? 62 ; 4 c). */
const KNOWN = /\x1b\[\?\d+u/;
const KIND = /\x1b\[\?[\d;]*c/;

/**
 * Asks the terminal whether it knows the protocol, before Ink starts (stdin must be in raw mode). Every terminal says
 * what kind it is when asked, and answers in order, so one that says only that is known at once not to. What is typed
 * meanwhile stays in stdin for Ink.
 *
 * Ink could ask, but gives up after 200 ms, and its own first frame takes that long on a busy Mac: the answer was there,
 * unread, and no box could have had its repeats marked. So when the time is up here, what has come is read first.
 */
function knowsProtocol(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let read = ''; // latin1: a character cut in two by a read stays whole when given back
    const done = () => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.pause(); // Ink reads it with 'readable'
      const typed = read.replace(KNOWN, '').replace(KIND, '');
      if (typed) stdin.unshift(Buffer.from(typed, 'latin1'));
      resolve(KNOWN.test(read));
    };
    const onData = (d: Buffer) => {
      read += d.toString('latin1');
      if (KIND.test(read)) done();
    };
    // A timer that is late runs before stdin is read; setImmediate comes after that, and may find the answer read.
    const timeUp = () => {
      if (!KIND.test(read)) done();
    };
    const timer = setTimeout(() => setImmediate(timeUp), timeoutMs);
    stdin.on('data', onData);
    stdout.write('\x1b[?u\x1b[c');
  });
}

let asked: NodeJS.ReadStream | undefined;

/**
 * Finds out whether the terminal can mark repeats, and has open boxes use it if so. Called before Ink draws anything
 * with a box in it; asking the same terminal again (after the question whether to trust the project) costs nothing.
 */
export async function startKeyReports(
  stdin: NodeJS.ReadStream,
  stdout: NodeJS.WriteStream,
  timeoutMs = 500,
): Promise<boolean> {
  if (asked === stdin) return terminal !== undefined;
  asked = stdin;
  forget();
  terminal = (await knowsProtocol(stdin, stdout, timeoutMs)) ? stdout : undefined;
  if (terminal) readReports(stdin);
  return terminal !== undefined;
}
