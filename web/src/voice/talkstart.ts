/**
 * The conversation that should open with Talk on. Home has no conversation for Talk to run in, so its Talk button
 * opens one and leaves its id here; that conversation turns Talk on once, when it finds the id, as if the owner had
 * pressed its own Talk button.
 */
let waiting: string | undefined;

/** Asks the conversation `sessionId` to turn Talk on when it shows. */
export function startTalkIn(sessionId: string): void {
  waiting = sessionId;
}

/** Whether `sessionId` was asked to open with Talk on; true once, then false until asked again. */
export function takeTalkStart(sessionId: string): boolean {
  if (waiting !== sessionId) return false;
  waiting = undefined;
  return true;
}
