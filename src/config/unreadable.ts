import { parse } from 'smol-toml';
import { parseConfigText } from './index';

/**
 * Why quail won't change a config.toml that holds `text`, or undefined when it can: a file that isn't TOML can't be
 * read back to check that an edit did what it should and nothing else. The start does read one with a shell line in it
 * (`OPENROUTER_API_KEY=…`), by leaving that line out. The sentence names the line and what to do about it, and never
 * quotes it, since it may hold a key.
 */
export function whyUnreadable(text: string): string | undefined {
  if (isToml(text)) return undefined;
  try {
    const { skipped } = parseConfigText(text);
    const lines = text.split('\n');
    // Some lines of that shape are TOML (`EDITOR="vim"`), and those are not in the way.
    const inTheWay = skipped.find((s) => !isToml(lines[Number(s.path.replace('line ', '')) - 1])) ?? skipped[0];
    const why = inTheWay.message.replace(' — skipped', '');
    return `config.toml can't be changed because of ${inTheWay.path}: ${why} Then try again.`;
  } catch (e) {
    const { line, message } = e as { line?: number; message: string };
    const why = message.split('\n')[0].replace('Invalid TOML document: ', '');
    return `config.toml can't be changed because line ${line} can't be read (${why}). Correct that line, then try again.`;
  }
}

function isToml(text: string): boolean {
  try {
    parse(text);
    return true;
  } catch {
    return false;
  }
}
