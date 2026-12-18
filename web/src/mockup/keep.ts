import type { MethodResult } from '../../../src/engine/protocol/results';

/**
 * Where the Mockups pane's Keep form is: the owner is typing a path; the engine found a file there and the pane asks
 * before replacing it; the file was saved; or the engine refused, in its own words (which say what to do next).
 */
export type KeepStep =
  | { kind: 'editing'; path: string }
  | { kind: 'confirming'; path: string }
  | { kind: 'saved'; path: string }
  | { kind: 'refused'; message: string };

/** The longest path the engine takes (mockup.keep's schema); the field stops there. */
export const KEEP_PATH_LIMIT = 500;

/**
 * The form's next step after the engine answered a Keep for `path`: saved, asking to replace the file the engine
 * named, or refused. A failed request arrives as `{ error }`, its message as the engine (or the connection) wrote it.
 */
export function keepAfter(result: MethodResult<'mockup.keep'> | { error: string }, path: string): KeepStep {
  if ('error' in result) return { kind: 'refused', message: result.error || `quail couldn't save ${path}. Try again.` };
  if ('exists' in result) return { kind: 'confirming', path: result.path };
  return { kind: 'saved', path: result.path };
}

/** The one line the pane shows under the field for a step, or undefined while the owner is still typing. */
export function keepLine(step: KeepStep): string | undefined {
  switch (step.kind) {
    case 'editing':
      return undefined;
    case 'confirming':
      return `Replace ${step.path}?`;
    case 'saved':
      return `Saved as ${step.path}.`;
    case 'refused':
      return step.message;
  }
}

/** A Keep path the owner typed is worth sending: something other than spaces, within the engine's limit. */
export const canKeep = (path: string) => path.trim() !== '' && path.length <= KEEP_PATH_LIMIT;

/**
 * What Escape does in the open Keep form: on Replace? it goes back to the path field (as Cancel does there); anywhere
 * else it closes the form. The form marks itself as owning Escape, so a waiting approval is not declined by it.
 */
export function keepEscape(step: KeepStep | undefined): 'back' | 'close' {
  return step?.kind === 'confirming' ? 'back' : 'close';
}
