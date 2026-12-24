import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { inView } from './page-view';

/*
 * A command, a path or a grant that holds words in Hebrew or Arabic, as the page draws it: its parts stand from left
 * to right in the order they run, which the browser's own rules for mixed text turn round. Measured where the letters
 * are drawn, since the text itself is the same either way.
 */

const COMMAND = 'cp "אבג" "דהו" /tmp/זחט/יכל 1 && rm סעפ';
/** The command's own words, in the order they run. */
const PARTS = ['cp', 'אבג', 'דהו', '/tmp', 'זחט', 'יכל', '1', '&&', 'rm', 'סעפ'];

const approval = (over: Partial<Extract<Block, { kind: 'approval' }>> = {}): Block => ({
  id: 't:2',
  kind: 'approval',
  turnId: 't',
  decisionId: 'd1',
  tool: 'run_command',
  label: COMMAND,
  command: COMMAND,
  risk: 'exec',
  choices: ['yes', 'always', 'edit', 'no'],
  ...over,
});
const call = (over: Partial<Extract<Block, { kind: 'tool' }>> = {}) =>
  ({
    id: 'a',
    kind: 'tool',
    turnId: 't',
    callId: 'c',
    name: 'run_command',
    label: COMMAND,
    risk: 'exec',
    state: 'done',
    ...over,
  }) as Block;
/** Draws the transcript with `blocks`, everything in it open. */
const transcript = (blocks: Block[], mode = 'work', live = false) => `
  const page = T.draw('Transcript', { blocks: ${JSON.stringify(blocks)}, mode: '${mode}', live: ${live}, onAnswer: async () => true });
  for (let i = 0; i < 3; i++) {
    for (const closed of page.querySelectorAll('[aria-expanded=false]')) closed.click();
    await wait();
  }`;

describe.runIf(process.platform === 'darwin')('the words of a command', { timeout: 60_000 }, () => {
  it('stand on the card in the order they run, and copy as they were asked', async () => {
    const got = await inView(`
      const card = T.draw('ApprovalCard', { block: ${JSON.stringify(approval())}, onAnswer: async () => true, autoFocus: false });
      const code = card.querySelector('.approval-preview');
      return { drawn: drawn(code, ${JSON.stringify(PARTS)}), text: code.textContent };
    `);
    expect(got).toEqual({ drawn: PARTS, text: COMMAND });
  });

  it('do so in what a grant would allow, on the line and in the button’s words', async () => {
    const block = approval({ rerunPrefix: 'cp אבג דהו', reason: 'it writes to /tmp/אבג/דהו' });
    const got = await inView(`
      const card = T.draw('ApprovalCard', { block: ${JSON.stringify(block)}, onAnswer: async () => true, autoFocus: false });
      const grant = card.querySelector('.approval-grant');
      grant.style.display = 'block';
      const described = document.getElementById(button('Always allow').getAttribute('aria-describedby'));
      const spoken = document.createElement('div');
      spoken.textContent = described.textContent;
      document.body.append(spoken);
      const parts = ['cp', 'אבג', 'דהו'];
      return [drawn(grant, parts), drawn(spoken, parts), drawn(card.querySelector('.approval-reason'), ['/tmp', 'אבג', 'דהו'])];
    `);
    expect(got).toEqual([
      ['cp', 'אבג', 'דהו'],
      ['cp', 'אבג', 'דהו'],
      ['/tmp', 'אבג', 'דהו'],
    ]);
  });

  it('do so once it is answered, on its line and in the card it opens to', async () => {
    const got = await inView(`
      ${transcript([approval({ answer: 'yes' })])}
      return [...page.querySelectorAll('.answered-ask, .approval-preview')].map((e) => drawn(e, ${JSON.stringify(PARTS)}));
    `);
    expect(got).toEqual([PARTS, PARTS]);
  });

  it('do so in the row of the call, in what the row opens to and in the line of a turn at work', async () => {
    const rows = await inView(`
      ${transcript([call({ summary: 'exit 1\nand what it said', state: 'error' })])}
      return [...page.querySelectorAll('.tool-label, .tool-more')].map((e) => drawn(e, ${JSON.stringify(PARTS)}));
    `);
    expect(rows).toEqual([PARTS, PARTS]);
    const line = await inView(`
      ${transcript([call({ state: 'running' })], 'code', true)}
      return drawn(page.querySelector('.activity-text'), ${JSON.stringify(PARTS)});
    `);
    expect(line).toEqual(PARTS);
  });

  it('do so above the card a row opens to in place of its output', async () => {
    const card = { kind: 'problems', items: [{ file: 'a.ts', severity: 'error', message: 'No' }] } as const;
    const got = await inView(`
      ${transcript([call({ summary: 'exit 1\nand what it said', state: 'error', card: { ...card, items: [...card.items] } })])}
      if (!page.querySelector('.tool-card')) throw new Error('no card');
      return drawn(page.querySelector('.tool-more'), ${JSON.stringify(PARTS)});
    `);
    expect(got).toEqual(PARTS);
  });

  it('stand so in the name of a tool that doesn’t exist, in its row and opened', async () => {
    const named = { name: 'open_\u202egpj.exe', label: '', summary: 'unknown tool\nand more', state: 'error' } as const;
    const got = await inView(`
      ${transcript([call(named)])}
      const tooltip = page.querySelector('.tool-row').title;
      return { named: page.textContent.split('open_gpj.exe').length - 1, turned: page.textContent.includes('\u202e'), tooltip };
    `);
    expect(got).toEqual({ named: 2, turned: false, tooltip: 'open_gpj.exe' });
  });

  it('do so in the path of a change', async () => {
    const got = await inView(`
      const block = ${JSON.stringify(approval({ tool: 'edit_file', label: 'אבג/דהו.ts', command: undefined }))};
      const card = T.draw('ApprovalCard', { block, onAnswer: async () => true, autoFocus: false });
      return drawn(card.querySelector('.approval-question'), ['אבג', 'דהו', '.ts']);
    `);
    expect(got).toEqual(['אבג', 'דהו', '.ts']);
  });
});

describe.runIf(process.platform === 'darwin')('the lines of a change', { timeout: 60_000 }, () => {
  const LINE = ['=', 'אבג', '*', 'דהו', ';'];

  it('stand in the order the file has them, on the card and in the Changes pane, with the path over them', async () => {
    const preview = '   1 - x = 1;\n   1 + x = אבג * דהו;\n   2   y = אבג * דהו;';
    const patch =
      'diff --git a/אבג/דהו.ts b/אבג/דהו.ts\n--- a/אבג/דהו.ts\n+++ b/אבג/דהו.ts\n@@ -1,2 +1,2 @@\n-x = 1;\n+x = אבג * דהו;\n y = אבג * דהו;\n';
    const got = await inView(`
      const block = ${JSON.stringify(approval({ tool: 'edit_file', label: 'a.ts', command: undefined, preview }))};
      const card = T.draw('ApprovalCard', { block, onAnswer: async () => true, autoFocus: false });
      const pane = T.draw('DiffBody', { reply: { heading: 'h', patch: ${JSON.stringify(patch)}, truncated: false } });
      const [added, same] = [pane.querySelector('.diff-line.diff-add'), pane.querySelector('.diff-line.diff-context')];
      const parts = ${JSON.stringify(LINE)};
      const code = card.querySelector('.approval-preview');
      return {
        card: drawn(code.querySelector('.diff-add'), ['1 +', 'x', ...parts]),
        pane: [added, same].map((line) => drawn(line.querySelector('.diff-text'), parts)),
        path: drawn(pane.querySelector('.diff-path'), ['אבג', 'דהו', '.ts']),
        text: code.textContent,
      };
    `);
    expect(got).toEqual({
      card: ['1 +', 'x', ...LINE],
      pane: [LINE, LINE],
      path: ['אבג', 'דהו', '.ts'],
      text: preview,
    });
  });
});

describe.runIf(process.platform === 'darwin')('a word with a joiner in it', { timeout: 60_000 }, () => {
  it('stays one word in a change, read from right to left', async () => {
    const preview = '   1 + می\u200Cخواهم';
    const got = await inView(`
      const block = ${JSON.stringify(approval({ tool: 'edit_file', label: 'a.ts', command: undefined, preview }))};
      const card = T.draw('ApprovalCard', { block, onAnswer: async () => true, autoFocus: false });
      return drawn(card.querySelector('.approval-preview'), ['1 +', 'می', 'خواهم']);
    `);
    expect(got).toEqual(['1 +', 'خواهم', 'می']);
  });
});

describe.runIf(process.platform === 'darwin')('words that are no command', { timeout: 60_000 }, () => {
  it('read as their language does: a search, a question and its options', async () => {
    const question = { text: 'איזה מסד נתונים?', options: ['אבג דהו'] };
    const got = await inView(`
      ${transcript([call({ name: 'web_search', label: 'אבג דהו' })])}
      const block = ${JSON.stringify(approval({ tool: 'ask_user', question, choices: ['pick', 'no'] }))};
      const card = T.draw('ApprovalCard', { block, onAnswer: async () => true, autoFocus: false });
      return [
        drawn(page.querySelector('.tool-label'), ['אבג', 'דהו']),
        drawn(card.querySelector('.approval-question'), ['איזה', 'מסד']),
        drawn(card.querySelector('.question-option'), ['אבג', 'דהו']),
      ];
    `);
    expect(got).toEqual([
      ['דהו', 'אבג'],
      ['מסד', 'איזה'],
      ['דהו', 'אבג'],
    ]);
  });

  it('says in the box a command is edited in which of its characters don’t show', async () => {
    const command = 'echo a\u001b]0;b\u202Ec';
    const got = await inView(`
      const card = T.draw('ApprovalCard', { block: ${JSON.stringify(approval({ label: command, command }))}, onAnswer: async () => true, autoFocus: false });
      const before = card.querySelector('.approval-unseen');
      // A click counts once the card has been in sight for a moment (APPROVAL_GRACE_MS).
      await wait();
      await wait();
      button('Edit first').click();
      await wait();
      const box = card.querySelector('textarea');
      const said = card.querySelector('.approval-unseen').textContent;
      const described = (box.getAttribute('aria-describedby') ?? '').split(' ').some((id) => id && document.getElementById(id)?.textContent.includes(said));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, 'echo a');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      await wait();
      return { before, said, described, after: card.querySelector('.approval-unseen')?.textContent };
    `);
    expect(got).toEqual({
      before: null,
      said: 'This command holds characters that don’t show: \\u001b, \\u202e',
      after: 'Characters that don’t show were taken out: \\u001b, \\u202e',
      described: true,
    });
  });
});
