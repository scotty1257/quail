/**
 * Harness messages that send a code-mode turn back to work when it is about to end too early. Both are off by
 * default (checks.finishGate, checks.continueOnAnnounce); an eval arm turns them on to measure them.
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
