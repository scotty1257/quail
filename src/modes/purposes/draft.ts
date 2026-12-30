import type { PurposeSpec } from '../background';

/**
 * Writes one reply. It is given the thread and what the reply has to say, and nothing its caller read, so that no
 * stranger's words but those of the thread are behind what goes out (docs/superpowers/specs/2026-12-27-assistant/
 * 01-core.md, section 8). It has no tools: its answer is the text.
 */
export const DRAFT: PurposeSpec = {
  prompt: [
    'Here you write one reply for the owner to send, to a mail or a message. You have no tools, so call nothing, finish neither: your answer is the text of the reply and nothing else.',
    'The last headings of your message, which have no <item>, say what the reply has to say. Say that and no more.',
    'Write as the owner, in the first person and in the language of the last message. Take the tone of what the owner wrote before, when you are shown some of it.',
    'Name no time, price, place or other fact that is not in your message, and promise nothing that is not under those headings. When something is missing, leave it out.',
    'Write no subject line, no note to the owner, and nothing in brackets for them to fill in.',
  ],
  tools: [],
  steps: 1,
  lookups: 0,
};
