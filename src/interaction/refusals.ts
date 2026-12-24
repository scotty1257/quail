/**
 * How a call that quail turned down before it ran reads afterwards. Free of imports, so the page can use it too.
 */

/**
 * How quail's refusals of a call begin (admitCall, ToolRunner.run and cutOff, readQuestion), each with the summary its
 * row has. test/refused-replay.test.ts makes them in a live session, so a refusal whose words change fails there. The
 * last two are only a notice while the turn runs (Refusal.shown).
 */
const REFUSALS: readonly (readonly [begins: RegExp, summary: string])[] = [
  [/^Invalid arguments for \S+ — nothing was run\.\n/, 'bad arguments'],
  [/^The arguments of this \S+ call are not (?:a JSON object|valid JSON)\b/, 'bad arguments'],
  [
    /^ask_user (?:needs a question: |needs at least \d|takes at most \d)[^\n]* your recommendation first\./,
    'bad arguments',
  ],
  [/^Unknown tool "[^"\n]*"\. Available: /, 'unknown tool'],
  [/^\S+ isn't available to this agent\. Use: /, 'not available here'],
  [/^Plan mode is read-only: \S+ /, 'plan mode: read-only'],
  [/^Blocked: \S+ [\s\S]* is not allowed by [^\n]*\. Don't retry it; /, 'blocked by permissions'],
  [/^A hook blocked this \S+ call: /, 'blocked by hook'],
  [/^The user rejected the plan\. /, 'plan rejected'],
  [/^The user wants changes to the plan: /, 'changes requested'],
  [/^This call was cut off: /, 'cut off at the token limit'],
  [/^You already made this exact call several times\. /, 'repeated call'],
  [/^Your last \d+ \S+ calls all returned the same output, /, 'same output again'],
];

/**
 * The summary of the refusal a stored tool result is, or undefined for a call that ran. `said` is the result as the
 * call was answered (asAnswered). A declined or interrupted call has its own test (wasDeclined, wasInterrupted).
 */
export function refusedAs(said: string): string | undefined {
  return REFUSALS.find(([begins]) => begins.test(said))?.[1];
}

/** The summaries of the calls that never ran: the refusals', and those of a call the owner declined or stopped. */
export const UNRUN_SUMMARIES: ReadonlySet<string> = new Set([
  'declined',
  'interrupted',
  ...REFUSALS.map(([, summary]) => summary),
]);
