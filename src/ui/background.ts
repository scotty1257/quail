/**
 * Is the terminal's background light or dark? From COLORFGBG ("15;0" = light text on black) when the terminal
 * sets it, otherwise by asking the terminal for its background colour (OSC 11) before the app starts.
 */
export type Background = 'light' | 'dark';

export function fromColorFgBg(value: string | undefined): Background | undefined {
  const bg = Number(value?.split(';').at(-1));
  if (!value || !Number.isInteger(bg)) return undefined;
  return bg === 7 || (bg >= 9 && bg <= 15) ? 'light' : 'dark';
}

/** An OSC 11 reply ("ESC]11;rgb:ffff/ffff/ffff BEL") → light or dark by perceived brightness. */
export function fromOsc11(reply: string): Background | undefined {
  const m = /rgba?:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i.exec(reply);
  if (!m) return undefined;
  const [r, g, b] = m.slice(1, 4).map((h) => parseInt(h, 16) / (16 ** h.length - 1));
  return 0.299 * r + 0.587 * g + 0.114 * b > 0.5 ? 'light' : 'dark';
}

/** Ask the terminal (stdin must be in raw mode). Resolves undefined if it doesn't answer within `timeoutMs`. */
export function queryBackground(
  stdin: NodeJS.ReadStream,
  stdout: NodeJS.WriteStream,
  timeoutMs = 150,
): Promise<Background | undefined> {
  return new Promise((resolve) => {
    let buf = '';
    const done = (b: Background | undefined) => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.pause(); // hand stdin back in paused mode; Ink reads it with 'readable'
      resolve(b);
    };
    const onData = (d: Buffer) => {
      buf += d.toString('latin1');
      if (/\x07|\x1b\\/.test(buf)) done(fromOsc11(buf));
    };
    const timer = setTimeout(() => done(undefined), timeoutMs);
    stdin.on('data', onData);
    stdout.write('\x1b]11;?\x07');
  });
}
