import { readFileSync, writeFileSync } from 'node:fs';
import type { Config } from '../config';
import { exportJournal, importJournal, runMemoryCommand } from '../memory/commands';
import * as store from '../store/db';
import { renderMarkdown } from '../ui/markdown';
import { saveFailure } from '../util/savefailure';
import type { CliArgs } from './args';
import { fail } from './fail';

/**
 * `quail memory [list | add <fact> | rm <id> | export [path] | import <path> | search … | edit … | undo | history …
 * | profile | people]` (`quail memories` and `forget` work too): long-term memory from the shell.
 */
export async function memoryCommand(config: Config, { rest: args }: CliArgs) {
  const [action = 'list', ...rest] = args;
  if (action === 'add') {
    const text = rest.join(' ').trim();
    if (!text) fail('Usage: quail memory add <fact>');
    console.log(`Saved #${store.addMemory(text)}`);
    return;
  }
  if (action === 'export') {
    const text = exportJournal();
    if (!rest[0]) return void process.stdout.write(text);
    try {
      writeFileSync(rest[0], text, { mode: 0o600 });
    } catch (e) {
      fail(saveFailure(rest[0], e));
    }
    console.log(`Wrote ${text ? text.trimEnd().split('\n').length : 0} memory events to ${rest[0]}`);
    return;
  }
  if (action === 'import') {
    if (!rest[0]) fail('Usage: quail memory import <path> (a file from quail memory export)');
    let text: string;
    try {
      text = readFileSync(rest[0], 'utf8');
    } catch (e) {
      fail(`Can't read ${rest[0]}: ${(e as Error).message}`);
    }
    const n = importJournal(text);
    console.log(
      `Imported ${n.applied} memory events (${n.duplicates} already here${n.skipped ? `, ${n.skipped} lines skipped: not memory events` : ''})`,
    );
    return;
  }
  if ((action === 'rm' || action === 'forget') && !Number.isInteger(Number(rest[0]?.replace('#', '')))) {
    fail('Usage: quail memory rm <id> (quail memory list shows the ids)');
  }
  // Without the #: a shell takes `#12` for a comment, and the command would then undo another change.
  const r = await runMemoryCommand(config, [action, ...rest], (id) => `run quail memory undo ${id}`);
  if (r.markdown) console.log(`\n${renderMarkdown(r.markdown)}\n`);
  if (r.notice) {
    if (r.notice.tone === 'error') fail(r.notice.text);
    console.log(r.notice.text);
  }
}
