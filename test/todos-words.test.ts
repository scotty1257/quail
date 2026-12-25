import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { cmdTodos } from '../src/interaction/slash/session';
import * as store from '../src/store/db';
import { oneLine, SAVED_WORDS, shownInTerminal, shownOnPage } from './markdown-words';

/*
 * The list of /todos is Markdown, and a to-do's words in it are not: they are shown as they were saved, in the
 * terminal (src/ui/markdown.ts) and on the page (web/src/markdown.tsx).
 */

beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-todowords-')), 'quail.db'));
});

/** What /todos says, as the Markdown each surface draws. */
function listed(): string {
  let said = '';
  cmdTodos({ host: { say: (text: string) => (said = text) } } as never);
  return said;
}

describe.each([
  ['the terminal', shownInTerminal],
  ['the page', shownOnPage],
])('a to-do in the list of /todos, in %s', (_, shown) => {
  it.each(SAVED_WORDS)('shows as it was saved: %j', (text) => {
    const id = store.addTodo(text);
    expect(shown(listed())).toContain(`${oneLine(text)} #${id}`);
  });

  it('shows when it is due as it was saved too', () => {
    const id = store.addTodo('Water the *ferns*', 'by _noon_ on 2026-12-31');
    expect(shown(listed())).toContain(`Water the *ferns* (due by _noon_ on 2026-12-31) #${id}`);
  });

  it('keeps its box', () => {
    store.addTodo('# Water the ferns');
    expect(listed()).toMatch(/^- \[ \] /m);
  });
});
