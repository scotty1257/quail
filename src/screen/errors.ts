/** Why a screen action failed, so a caller can tell a missing permission from a stale element number. */
export type ScreenErrorCode =
  | 'accessibility'
  | 'screen-recording'
  | 'gone'
  | 'focus'
  | 'self'
  | 'usage'
  | 'unsupported'
  | 'timeout'
  | 'no-swiftc'
  | 'build'
  | 'bad-output'
  | 'not-macos'
  | 'error';

/** A screen action that failed, with a message written for the user (or the model) to act on. */
export class ScreenError extends Error {
  constructor(
    message: string,
    readonly code: ScreenErrorCode,
  ) {
    super(message);
    this.name = 'ScreenError';
  }
}
