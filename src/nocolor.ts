import chalk from 'chalk';

/**
 * NO_COLOR (https://no-color.org). chalk doesn't read it, and turning chalk off would also lose bold and inverse,
 * which draw the prompt's cursor. So the colour codes are taken out of what is written to the terminal and every
 * other code stays.
 */

/** Whether dropColours has taken effect; false until the entry point calls it, so a test's environment can't. */
let dropped = false;

/** Take the colours out of everything written to `streams` when NO_COLOR is set; FORCE_COLOR wins, as in Node. */
export function dropColours(streams: Pick<NodeJS.WriteStream, 'write'>[], env: NodeJS.ProcessEnv = process.env): void {
  if (!env.NO_COLOR || env.FORCE_COLOR !== undefined) return;
  dropped = true;
  // At level 0 (a pipe, TERM=dumb) quail colours nothing, and what goes down a pipe must arrive byte for byte.
  if (chalk.level === 0) return;
  for (const stream of streams) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) =>
      write(typeof chunk === 'string' ? withoutColours(chunk) : chunk, ...rest)) as typeof stream.write;
  }
}

/** How many colours quail may draw with, as chalk.level counts them. Art that is only colour asks before it is drawn. */
export const colourLevel = (): number => (dropped ? 0 : chalk.level);

/** `text` without its colour codes. Bold, dim, underline, inverse and resets stay. */
export function withoutColours(text: string): string {
  return text.replace(/\x1b\[([\d;:]*)m/g, (_code, params: string) => {
    const kept = stylesOnly(params.split(';'));
    return kept.length ? `\x1b[${kept.join(';')}m` : '';
  });
}

/** The parameters of one style code that set no colour. */
function stylesOnly(params: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < params.length; i++) {
    const n = Number.parseInt(params[i] || '0', 10);
    // `38;5;n` and `38;2;r;g;b` name their colour in the parameters after them, `38:2::r:g:b` in its own.
    if ((n === 38 || n === 48 || n === 58) && !params[i].includes(':')) i += params[i + 1] === '5' ? 2 : 4;
    else if (!setsColour(n)) kept.push(params[i]);
  }
  return kept;
}

/** Whether a style code sets, or puts back, the colour of the text, its background or its underline. */
const setsColour = (n: number) => (n >= 30 && n <= 49) || n === 58 || n === 59 || (n >= 90 && n <= 107);
