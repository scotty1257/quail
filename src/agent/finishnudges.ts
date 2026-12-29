/**
 * Harness messages that send a code-mode turn back to work when it is about to end too early. All are off by
 * default (checks.finishGate, checks.continueOnAnnounce, checks.tryIt); an eval arm turns them on to measure them.
 */

/**
 * The finish gate's message, sent once a turn after a code-mode turn that edited files tries to finish. In the v06
 * baseline (ornith-1.5:9b) 6 of 72 runs failed because the model ran the project's tests, which didn't cover the new
 * behaviour, saw them pass and finished with wrong code. Worded as short numbered steps a 4B model can follow.
 */
export const FINISH_CHECK_MESSAGE = [
  '[finish check] Before you finish, check your work against the task.',
  '1. List each requirement in the task. For each one, name where the code meets it (path:line).',
  "2. New behaviour that the existing tests don't cover: try it now with a short inline check (node -e or python3 -c) in the project folder. Don't leave new files behind unless the task asked for them.",
  '3. Check the cases the task names: missing items, empty input, other users, values not sent.',
  '4. Follow how the project already does things (its logger, its errors, its helpers).',
  'If something is missing or wrong, fix it and run the tests again. Then finish with a short summary.',
].join('\n');

/**
 * The continue nudge's message (checks.continueOnAnnounce). In the v06 baseline 3 of 72 runs ended on a reply such as
 * "Let me put the debug file in the working directory instead." with no tool call, each right after a refused command.
 */
export const CONTINUE_MESSAGE =
  "[continue] You said what you would do next but didn't do it. Do it now with a tool call, or finish with a short summary if the task is done.";

/**
 * What a reply is sent back with, once a turn, whose call wasn't run because a `</think>` after it left it in doubt. It
 * doesn't name the tag, which the model could take for the end of its own reasoning. The call may be quoted from a file
 * or a page, so nothing of it is in here but the name of the tool.
 */
export const thoughtCallMessage = (tool: string): string =>
  [
    `[not run] Your last reply had a ${tool} call in what looks like your reasoning, so nothing was run.`,
    `If you want it run, call ${tool} now and write nothing else.`,
    'If you were only showing it, or quoting a file or a page, write your answer again with it in a code block.',
  ].join(' ');

/** Phrases that start an action the model says it is about to take. */
const ANNOUNCE = /(^|[\s,;])(let me|let's|i'll|i will|i'm going to|i am going to|now i|next,? i)\b/;
/** Phrases that end a real summary or hand back to the user, even with "I'll" or "let me" in them. */
const HANDS_BACK =
  /\b(let me know|if you|if needed|you can|would you|should i|want me|feel free|happy to|i(?:'ll| will) (?:leave|stop|wait|keep|be))\b/;

/** A list item: the model's last bullet describes the work, it isn't the model's next move. */
const LIST_ITEM = /^([-*+]|\d+[.)])\s/;

/**
 * A heading closing the reply (`## Changes:`, `**Next steps:**`, `Summary:`): it ends in a colon but announces
 * nothing. Short Title Case counts as a heading; "Here is the change:" is a sentence and does not.
 */
function isHeading(line: string): boolean {
  if (line.startsWith('#') || /^(\*\*|__).+(\*\*|__)$/.test(line)) return true;
  const words = line.replace(/:$/, '').split(/\s+/);
  return words.length <= 4 && words.every((w) => /^[A-Z0-9]/.test(w));
}

/**
 * Whether a reply with no tool calls ends by announcing a step it didn't take ("Let me check the logger.", "Here is
 * the change:"). Only the last sentence counts, and anything that hands back to the user wins, because a false nudge
 * costs a whole extra step: precision matters more than recall here.
 */
export function announcesNextStep(text: string): boolean {
  const trimmed = text.replace(/[’‘]/g, "'").trim();
  if (trimmed.endsWith('```')) return false;
  const rawLine = trimmed.split('\n').at(-1)?.trim() ?? '';
  if (LIST_ITEM.test(rawLine) || isHeading(rawLine)) return false;
  const lastLine = rawLine.replace(/[*_`\s]+$/, '');
  if (!lastLine || lastLine.endsWith('?')) return false;
  if (lastLine.endsWith(':')) return true;
  const sentence = (lastLine.split(/(?<=[.!?])\s+/).at(-1) ?? '').toLowerCase();
  return ANNOUNCE.test(sentence) && !HANDS_BACK.test(sentence);
}

/** Extensions of files that make up a UI: web pages and components, styles, and native app views. */
const UI_EXTENSIONS =
  /\.(tsx|jsx|html?|css|scss|sass|less|vue|svelte|astro|swift|xib|storyboard|xaml|axaml|razor|cshtml)$/i;
/** A test file or a file in a test folder: editing one isn't building UI. */
const TEST_PATH = /(^|[\\/])(__tests__|tests?)[\\/]|\.(test|spec)\.[^\\/.]+$/i;

/**
 * Whether an edited path is part of a UI the user could run and look at (checks.tryIt). Judged by extension alone, so
 * a `.ts` file behind a page doesn't count; test files never do, even `App.test.tsx`. Pass a path relative to the
 * project: in an absolute one, a `tests` folder above the project would make every file look like a test.
 */
export function isUiPath(path: string): boolean {
  return UI_EXTENSIONS.test(path) && !TEST_PATH.test(path);
}

/** Tool names that drive a browser: MCP tools are `<server>_<tool>`, so Playwright's come out as `…_browser_navigate`. */
const BROWSER_TOOL = /browser|playwright|puppeteer/i;
/** The browser actions the try-it steps use; a big browser server's other tools would only make the message longer. */
const BROWSER_STEPS = /navigate|snapshot|screenshot|click|type/i;
const MAX_BROWSER_TOOLS = 6;

/**
 * The tools among `names` that look like browser tools, sorted so the try-it message stays the same text for the same
 * tool set. A server with many of them (Playwright has about twenty) is cut to the ones the steps name.
 */
export function browserTools(names: Iterable<string>): string[] {
  const all = [...names].filter((n) => BROWSER_TOOL.test(n)).sort();
  if (all.length <= MAX_BROWSER_TOOLS) return all;
  const steps = all.filter((n) => BROWSER_STEPS.test(n));
  return (steps.length ? steps : all).slice(0, MAX_BROWSER_TOOLS);
}

/**
 * The try-it message (checks.tryIt), sent once a turn when a code-mode turn that edited UI files is about to
 * finish, after verify (and the finish gate) let it finish.
 * Small models stop once the build and tests pass and never open what they built, so the steps name the tools this
 * turn actually has: quail's browser tool or those from MCP, the screen tool for Mac apps, else the command line.
 */
export function tryItMessage(tools: { screen: boolean; browser: string[] }): string {
  // quail's own browser tool says how it goes; an MCP server's beside it would be a second way to do the same.
  const own = tools.browser.includes('browser');
  const browser = own ? [] : [...tools.browser].sort();
  const open = [
    own
      ? 'Open its address with browser, do the main thing the task asked for, look at the result, and read console for errors.'
      : '',
    browser.length
      ? `Open it with ${browser.join(', ')}: take a snapshot, do the main thing the task asked for, then look at the result.`
      : '',
    tools.screen ? 'For a Mac app use screen: focus it, look, click or type, then take a screenshot.' : '',
  ].filter(Boolean);
  if (!open.length)
    open.push(
      'Say how to open it, and check what you can from the command line: curl the page, or run the CLI with real arguments.',
    );
  return [
    '[try it] You changed UI files. Before you finish, run what you built and use it like a user would.',
    '1. Start it: run_command with background=true (the dev server, npm start, the built app). Read its output with jobs until it is ready. Fix startup errors first.',
    `2. ${open.join(' ')}`,
    '3. Check: the new feature works end to end; nothing is broken, cut off, overlapping or unlabeled; no errors in the output; the empty and error states.',
    '4. Fix what you find. Stop the background job with jobs when you are done. Finish with what you tried and what you saw.',
  ].join('\n');
}
