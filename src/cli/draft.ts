import type { Draft } from '../agent/ready';

/**
 * The message a command line sends, as the pipeline takes it. Only what the owner typed (the `-p` value or the
 * words after the command) is theirs to have its mentions read. Piped input (`curl page | quail ask "summarise"`)
 * goes with it but is never read, so a page that names `@~/.ssh/id_rsa` attaches nothing; with nothing typed it is
 * the whole message, and still not read. `quail today`'s briefing is quail's own text, carrying calendar and reminder
 * entries, and nothing in it is read either.
 */
export function commandLineDraft(o: { typed: string; piped?: string; briefing?: string }): Draft {
  if (o.briefing !== undefined) return { text: o.briefing };
  const piped = o.piped?.trim() ?? '';
  if (!o.typed) return { text: piped };
  return { text: o.typed, own: {}, ...(piped ? { input: piped } : {}) };
}
