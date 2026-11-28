/** How a doctor check came out. */
export type CheckStatus = 'ok' | 'warn' | 'fail';

/** One line of `quail doctor`. */
export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to do about a warning or failure. */
  fix?: string;
}
