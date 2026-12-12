import type { Config } from '../config';
import * as store from '../store/db';
import { renderMarkdown } from '../ui/markdown';
import type { CliArgs } from './args';
import { fail } from './fail';

/** `quail memory [list | add <fact> | rm <id>]` (`quail memories` and `forget` work too): long-term memory from the shell. */
export function memoryCommand(_config: Config, { rest: args }: CliArgs) {
  const [action = 'list', ...rest] = args;
  if (action === 'add') {
    const text = rest.join(' ').trim();
    if (!text) fail('Usage: quail memory add <fact>');
    console.log(`Saved #${store.addMemory(text)}`);
  } else if (action === 'rm' || action === 'forget') {
    const id = Number(rest[0]?.replace('#', ''));
    if (!rest[0] || !Number.isInteger(id)) fail('Usage: quail memory rm <id> (quail memory list shows the ids)');
    console.log(store.deleteMemory(id) ? `Forgot #${id}` : `No memory #${rest[0]}`);
  } else {
    const mems = store.allMemories();
    console.log(
      '\n' +
        renderMarkdown(mems.length ? mems.map((m) => `- ${m.text} \`#${m.id}\``).join('\n') : '_No memories yet._') +
        '\n',
    );
  }
}
