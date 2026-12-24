/**
 * How a call that quail turned down before it ran reads afterwards. Free of imports, so the page can use it too.
 */

/** One refusal's words from beginning to end; the group is the tool they name. `of` is the only tool that gets one. */
type RefusalText = readonly [whole: RegExp, summary: string, of?: string];

/** The summary of a call that didn't run because the owner's change to it couldn't be used (editedCall). */
export const UNUSABLE_EDIT = "can't run as you changed it";

/**
 * Quail's refusals of a call (admitCall, ToolRunner.run and cutOff, readQuestion), the owner's (declinedResult,
 * exitPlanCall) and that of a call that can't run as the owner changed it (unusableEditResult), each with the summary
 * its row has. test/refused-replay.test.ts makes them in a live session, so a refusal whose words change fails there.
 * They are matched whole, since a command can print the same words, and its result always ends with how it exited. A
 * hook's words can end in any way, so of that one only a command's exit line rules it out. The last two are only a
 * notice while the turn runs (Refusal.shown).
 */
const REFUSALS: readonly RefusalText[] = [
  [
    /^Invalid arguments for (\S+) — nothing was run\.\n[\s\S]*\nCall it again with corrected arguments\.$/,
    'bad arguments',
  ],
  [
    /^The arguments of this (\S+) call (?:are not (?:a JSON object|valid JSON)\b|can be read in two ways: )[\s\S]* and a line break as \\n\.(?: An apostrophe needs no backslash\.)?$/,
    'bad arguments',
  ],
  [
    /^ask_user (?:needs a question: |needs at least \d|takes at most \d)[^\n]* your recommendation first\.(?: Leave out "Other": [^\n]*\.)?$/,
    'bad arguments',
    'ask_user',
  ],
  [/^Unknown tool "[\s\S]*"\. Available: [\w-]*(?:, [\w-]+)*\.$/, 'unknown tool'],
  [/^(\S+) isn't available to this agent\. Use: [\w-]*(?:, [\w-]+)*\.$/, 'not available here'],
  [/^Plan mode is read-only: (\S+) [\s\S]* was not run\. [^\n]* with your plan\.$/, 'plan mode: read-only'],
  [
    /^Blocked: (\S+) [\s\S]* is not allowed by [^\n]*\. Don't retry it; find another way or ask the user\.$/,
    'blocked by permissions',
  ],
  [
    /^A hook blocked this (\S+) call: (?![\s\S]*\n\[(?:exit -?\d+|timed out after \d+s|interrupted)\](?:\n|$))/,
    'blocked by hook',
  ],
  [/^Not run: the command stops inside [^\n]*: they end the call early\.$/, 'command cut short', 'run_command'],
  [
    /^Web search is off, so nothing was searched\. Answer without it, and say what you could not check\.$/,
    'web search is off',
    'web_search',
  ],
  [/^The user declined this (\S+) call\.(?: The user said: [\s\S]*)? Do not retry it unchanged\.$/, 'declined'],
  [
    /^The user changed this (\S+) call before allowing it, but it can't run as changed \([\s\S]*\nThis is not a no: [^\n]*, or ask them\.$/,
    UNUSABLE_EDIT,
  ],
  [/^The user rejected the plan\. Wait for their instructions\.$/, 'plan rejected', 'exit_plan'],
  [
    /^The user wants changes to the plan: [\s\S]*\nKeep investigating [^\n]* with the revised plan\.$/,
    'changes requested',
    'exit_plan',
  ],
  [/^This call was cut off: [^\n]*, so it didn't run\. [^\n]*\.$/, 'cut off at the token limit'],
  [/^You already made this exact call several times\. [^\n]*, or answer the user\.$/, 'repeated call'],
  [/^Your last \d+ (\S+) calls all returned the same output, [^\n]*\.$/, 'same output again'],
];

/**
 * The refusal that `said` is, from beginning to end: the summary of its row, and the tool it names if it names one.
 * Undefined for anything else. `said` is a stored result as the call was answered; refusedAs (storedcall.ts) also
 * checks that the named tool is the one that was called.
 */
export function refusalIn(said: string): { summary: string; tool?: string } | undefined {
  for (const [whole, summary, of] of REFUSALS) {
    const match = whole.exec(said);
    if (match) return { summary, tool: match[1] ?? of };
  }
}

/** The summaries of the calls that never ran: the refusals', and that of a call the owner stopped. */
export const UNRUN_SUMMARIES: ReadonlySet<string> = new Set(['interrupted', ...REFUSALS.map(([, summary]) => summary)]);
