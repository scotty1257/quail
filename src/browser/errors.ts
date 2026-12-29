/** Why the browser couldn't do something, as the tool reports it; the message is a sentence for the model. */
export type BrowserProblem =
  | 'no-browser' // none is installed
  | 'busy' // another quail has the profile open
  | 'closed' // the window or Chrome itself went away
  | 'gone' // the element or page the call was about isn't there any more
  | 'refused' // quail doesn't do this, whatever was allowed
  | 'not-allowed' // the owner hasn't said yes to this site
  | 'usage'
  | 'timeout';

/** A problem with the browser that the model is told about; anything else thrown is a bug or an interrupted turn. */
export class BrowserError extends Error {
  constructor(
    message: string,
    readonly code: BrowserProblem,
  ) {
    super(message);
  }
}
