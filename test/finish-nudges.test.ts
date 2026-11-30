import { describe, expect, it } from 'vitest';
import { announcesNextStep, CONTINUE_MESSAGE, FINISH_CHECK_MESSAGE } from '../src/agent/finishnudges';
import { isHarnessMessage, toMarkdown } from '../src/attachments';

describe('announcesNextStep', () => {
  const announcing = [
    // Seen in the v06 baseline: the turn ended right after one of these.
    'The command was refused. Let me put the debug file in the working directory instead.',
    'Let me write a quick standalone debug script to trace the notes flow.',
    "I'll add the route to src/app.js now.",
    'I will run the tests again.',
    'Now I need to update the handler.',
    'Next I update the README.',
    'Next, I will update the README.',
    'Okay, let me check the logger first.',
    'Here is the change:',
    'The test failed.\n\nNow let me fix the import:\n',
    'Let me run the tests.**\n',
  ];
  const finished = [
    'Added the /notes/:id route and a test. All 11 tests pass.',
    "Fixed the parser. I'll leave the tests as they are.",
    'Done. Let me know if you want the old behaviour kept behind a flag.',
    "Should I also update the docs? I'll wait for your answer.",
    'Would you like me to add a test?',
    "If you want, I'll add a test for the empty case.",
    "I'll stop here.",
    'Everything passes.',
    '',
    'Let me know if anything else is needed!',
    "Here's the fix:\n```js\nconst id = Number(req.params.id);\n```",
    'Changed:\n- src/app.js: validate the id\n- test/app.test.js: a test for it',
    'The helper lets me skip the parse step.',
    // A heading as the last line ends a summary, it doesn't announce anything.
    'Added the route.\n\n**Next steps:**',
    'All tests pass.\n\nSummary:',
    '## Changes:',
    'Done.\n\n__Files changed:__',
    'Fixed it.\n\nNext Steps:',
    // A final bullet is part of a list, not the model's next move.
    "Done:\n- added the route\n- I'll also bump the version later.",
    "- Let's call it done",
    '* Let me know if the names are wrong',
    '1. Now I check the logger',
    '2) Next I would add a test:',
  ];
  it.each(announcing)('announces: %j', (text) => expect(announcesNextStep(text)).toBe(true));
  it.each(finished)('does not announce: %j', (text) => expect(announcesNextStep(text)).toBe(false));
});

describe('finish nudge messages', () => {
  it('carry tags that mark them as harness messages', () => {
    expect(FINISH_CHECK_MESSAGE.startsWith('[finish check] ')).toBe(true);
    expect(isHarnessMessage(FINISH_CHECK_MESSAGE)).toBe(true);
    expect(isHarnessMessage('[finish checklist] 1, 2')).toBe(false);
    expect(CONTINUE_MESSAGE.startsWith('[continue] ')).toBe(true);
    expect(isHarnessMessage(CONTINUE_MESSAGE)).toBe(true);
    expect(isHarnessMessage('[continue the list] 1, 2')).toBe(false);
    expect(isHarnessMessage('continue')).toBe(false);
  });

  it('are kept out of exports as your words', () => {
    const md = toMarkdown('t', 'm', [{ role: 'user', content: FINISH_CHECK_MESSAGE }]);
    expect(md).toContain('> ⚙ [finish check] Before you finish');
    expect(md).not.toContain('## You');
  });
});
