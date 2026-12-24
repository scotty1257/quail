import type { Draft } from '../agent/ready';

/**
 * The message a command line sends, as the pipeline takes it. Only what the owner typed (the `-p` value or the
 * words after the command) is theirs to have its mentions read. Piped input (`curl page | quail ask "summarise"`)
 * goes with it but is never read, so a page that names `@~/.ssh/id_rsa` attaches nothing; with nothing typed it is
 * the whole message, and still neither read nor taken for the owner's words. `quail today`'s briefing is quail's own
 * text, carrying calendar and reminder entries, and nothing in it is read either.
 */
export function commandLineDraft(o: { typed: string; piped?: string; briefing?: string }): Draft {
  if (o.briefing !== undefined) return { text: o.briefing };
  const piped = o.piped?.trim() ?? '';
  return { text: o.typed, own: {}, ...(piped ? { input: piped } : {}) };
}

/** Whether a command line's message has nothing to send: nothing typed, and nothing piped in to stand in for it. */
export const nothingToSend = (message: Draft) => !message.text && !message.input;
