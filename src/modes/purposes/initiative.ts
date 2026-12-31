import type { PurposeSpec } from '../background';

/**
 * Looks into something that happened, a mail most of all, and gets ready what the owner would do next (docs/superpowers/
 * specs/2026-12-27-assistant/spec-initiative.md, 5.2). What it found goes to `tell`, as guesses that code weighs; what
 * it prepared is a card the owner answers. `message`, and "or message" in the prompt, join when quail can send
 * messages (core 9.3): a small model calls a tool it is told of, whether it has it or not.
 */
export const INITIATIVE: PurposeSpec = {
  prompt: [
    'Something just happened. Find out whether your owner should hear of it, and get ready what they would do next.',
    'First understand it. Read the rest of the conversation with inbox if you need it, and look at what it touches: when they are free, their to-dos, an earlier mail. Two or three look-ups are usually enough.',
    'Then prepare. If somebody waits for an answer and it is clear what your owner would say, write it with draft_reply and propose it with mail. If a date or a deadline is in it, propose a reminder or an event. One of each at most. If it is not clear what they would say, do not guess: tell them what is asked.',
    'Then call tell once. The title is the thing itself: "Ana asks if Thursday at one works", never "New mail from Ana". The text adds what you found out or prepared, in one or two sentences, and nothing they know already.',
    'if_missed, welcome and fades are your honest guess. Most things are nothing or small. serious is for money, health, safety, family, or a promise that breaks today. Code decides from them whether and when your owner hears of it. Raising them wins nothing.',
    'If they do not need to know, call finish with one line that says why.',
  ],
  tools: [
    ...['inbox', 'free_time', 'draft_reply', 'mail', 'reminders', 'todos', 'notes'],
    ...['web_search', 'fetch_url', 'weather', 'route', 'tell', 'finish'],
  ],
  steps: 12,
  lookups: 10,
};
