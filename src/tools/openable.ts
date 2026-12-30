/** How often a run may call one tool that asks the web, unless it was given a number of its own. */
export const MOST_CALLS = 10;

/**
 * What a run nobody watches may ask of the web (src/agent/unattended.ts), its subagents' calls included.
 *
 * It opens the addresses its owner wrote in the prompt, those a search of it found, and where one of these led. The
 * model has the owner's calendar and memories before it, and reads invitations and pages that others wrote. One of
 * those could have it put the rest in an address (`https://x.example/?d=…`), and opening that sends it. An address
 * that was there before the model can hold none of it.
 *
 * What a page holds opens nothing: with a link for every word, which ones the model opens spells out what it read. A
 * search and a page for every word would do the same, only slower, so both have a limit.
 */
export class Openable {
  private known = new Set<string>();
  /** Where opening one of them led. */
  private led = new Set<string>();
  private calls = new Map<string, number>();

  /** `most`: how often a run may call one tool that asks the web, by what the run is for. */
  constructor(readonly most: number = MOST_CALLS) {}

  /** Counts a call of `tool`. False when the run has had all of them. */
  spend(tool: string): boolean {
    const calls = this.calls.get(tool) ?? 0;
    if (calls >= this.most) return false;
    this.calls.set(tool, calls + 1);
    return true;
  }

  add(addresses: readonly string[]): void {
    for (const address of addresses) {
      const key = keyOf(address);
      if (key) this.known.add(key);
    }
  }

  /**
   * An address that was opened turned out to be at `address`. It counts for mayOpen alone: a chat opens any address, so
   * there it can be one the model made up, and a row of those opened early would spell out what it reads later.
   */
  addLed(address: string): void {
    const key = keyOf(address);
    if (key) this.led.add(key);
  }

  /** Whether `address` was there before the model, to the letter. One that can't be read was not. */
  has(address: string): boolean {
    const key = keyOf(address);
    return key !== undefined && this.known.has(key);
  }

  /** Whether a turn nobody watches may open it: one of those, or where one of them led. */
  mayOpen(address: string): boolean {
    const key = keyOf(address);
    return this.has(address) || (key !== undefined && this.led.has(key));
  }
}

/** An address as it goes out: without the part after `#`, which stays on this Mac. Undefined for what isn't on the web. */
function keyOf(address: string): string | undefined {
  if (!URL.canParse(address)) return undefined;
  const url = new URL(address);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  url.hash = '';
  return url.href;
}

const WITH_SCHEME = /https?:\/\/[^\s<>"'`]+/gi;
/** What can't be next to a name, since it would be more of it: `nchen.de` is only the end of `münchen.de`. */
const IN_NAME = String.raw`\p{L}\p{M}\p{N}\p{So}\p{Cf}_@-`;
const DOT = '[.。．｡·・]';
const LABEL = String.raw`[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?`;
/** `example.com/page`, in any script. A name is read whole or not at all, and never out of an email address. */
const BARE = new RegExp(
  String.raw`(?<![/:${IN_NAME}]|${DOT})(?:${LABEL}\.)+(?:xn--[a-z\d-]+|[\p{L}\p{M}]{2,})(?![${IN_NAME}]|${DOT}[\p{L}\p{N}])` +
    String.raw`(?::\d+)?(?:[/?#][^\s<>"'\x60]*)?`,
  'giu',
);
/** What may end the sentence and not the address. */
const ENDS_SENTENCE = '?!:*_])}.,;';

/** `address` without those at its end. A pattern for them would try again from each sign of a long row of dots. */
function withoutEnd(address: string): string {
  let end = address.length;
  while (end > 0 && ENDS_SENTENCE.includes(address[end - 1])) end--;
  return address.slice(0, end);
}

const found = (text: string, what: RegExp) =>
  (text.match(what) ?? []).flatMap((address) => [address, withoutEnd(address)]);

/** The addresses in a person's text, also those written without `https://`. */
export const namedIn = (text: string): string[] => [...found(text, WITH_SCHEME), ...found(text, BARE)];

/** What makes a word an address: `https:evil`, `ftp://evil`, `evil.example`, `203.0.113.9`, `[2001:db8::1]`. */
const OPENS = /https?:\S|[\p{L}\p{N}]:[/\\]|[^\s.]\.\p{L}{2}|(?:\d+\.){3}\d|\[[\da-f]*:[\da-f.]*:/iu;
const MAIL_ADDRESS = /^[("'<[]*[\w.+-]+@[\w.-]+[)"'>\],;:!?]*$/;

/**
 * Whether a text has a web address in it, for one that must have none. namedIn() can miss one: it looks for what the
 * owner typed, and what it doesn't find stays closed. Here a miss lets a stranger's link through, so this takes
 * `Dr.Smith` for one rather than miss `evil。example`, which a browser opens as well. A mail address alone is none.
 */
export const holdsAddress = (text: string): boolean =>
  text
    .normalize('NFKC')
    .replace(/。|%2e/gi, '.')
    .split(/\s+/)
    .some((word) => !MAIL_ADDRESS.test(word) && OPENS.test(word));
