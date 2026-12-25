import { PassThrough } from 'node:stream';

/** A key as the keyboard has it: its code in the protocol, what it types, and what is held with it. */
export interface TypedKey {
  code: number;
  text?: string;
  shift?: boolean;
  option?: boolean;
}

export const ENTER: TypedKey = { code: 13 };
export const ESCAPE: TypedKey = { code: 27 };
export const BACKSPACE: TypedKey = { code: 127 };
export const letter = (text: string): TypedKey => ({
  code: text.toLowerCase().codePointAt(0) ?? 0,
  text,
  shift: text !== text.toLowerCase(),
});
/** "@" on a German keyboard. */
export const OPTION_L: TypedKey = { code: 108, text: '@', option: true };

const RAW: Record<number, string> = { 13: '\r', 127: '\x7f' };

/** The bytes kitty 0.51 sends for a key, by the flags of the protocol that are on (none: 0). */
export function kittyBytes(key: TypedKey, event: 'press' | 'repeat' | 'release', flags: number): string {
  const [marks, shifted, all, text] = [2, 4, 8, 16].map((bit) => (flags & bit) !== 0);
  if (event === 'release' && !(marks && all)) return '';
  if (!all && key.code === 27) return flags ? '\x1b[27u' : '\x1b';
  if (!all) return RAW[key.code] ?? key.text ?? '';
  const mods = 1 + (key.shift ? 1 : 0) + (key.option ? 2 : 0);
  const number = marks && event !== 'press' ? `:${event === 'repeat' ? 2 : 3}` : '';
  const code = shifted && key.shift && key.text ? `${key.code}:${key.text.codePointAt(0)}` : key.code;
  const typed = text && key.text && event !== 'release' ? `;${key.text.codePointAt(0)}` : '';
  const middle = mods > 1 || number ? `;${mods}${number}` : typed && ';';
  return `\x1b[${code}${middle}${typed}u`;
}

/** What a terminal answers when it is asked for its kind. */
export const KIND = '\x1b[?62;4;52c';

/**
 * A terminal that knows the kitty keyboard protocol, for Ink to draw on. It does what quail writes about the protocol
 * and sends each key as the flags of that moment say.
 */
export class KittyTerminal {
  readonly stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  readonly stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  /** The flags pushed so far, the last one on; nothing pushed: 0. */
  private stack = [0];
  private waiting: string[] | undefined;
  text = '';

  constructor(private readonly knows = true) {
    const { stdin, stdout } = this;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    Object.assign(stdout, { isTTY: true, columns: 100, rows: 40 });
    const write = stdout.write.bind(stdout);
    stdout.write = ((chunk: string, ...rest: never[]) => {
      if (this.waiting) this.waiting.push(String(chunk));
      else this.read(String(chunk));
      return write(chunk, ...rest);
    }) as typeof stdout.write;
  }

  get flags(): number {
    return this.stack.at(-1) ?? 0;
  }

  private read(output: string): void {
    this.text += output.replace(/\x1b\[[0-9;?<>=]*[A-Za-z]/g, '');
    for (const [, sign, number, final] of output.matchAll(/\x1b\[([?<>=]?)(\d*)([uc])/g)) {
      if (final === 'c') this.stdin.push(KIND);
      else if (!this.knows) continue;
      else if (sign === '?') this.stdin.push(`\x1b[?${this.flags}u`);
      else if (sign === '>') this.stack.push(Number(number));
      else if (sign === '<') this.stack = this.stack.length > 1 ? this.stack.slice(0, -1) : [0];
      else if (sign === '=') this.stack[this.stack.length - 1] = Number(number);
    }
  }

  send(key: TypedKey, event: 'press' | 'repeat' | 'release'): void {
    this.stdin.push(kittyBytes(key, event, this.flags));
  }

  tap(key: TypedKey): void {
    this.send(key, 'press');
    this.send(key, 'release');
  }

  /** The terminal reads nothing from here on, while keys still go out as its flags were: the worst it can do. */
  standStill(): void {
    this.waiting = [];
  }

  goOn(): void {
    const output = this.waiting ?? [];
    this.waiting = undefined;
    for (const chunk of output) this.read(chunk);
  }
}
