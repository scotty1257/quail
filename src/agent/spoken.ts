import { inContext } from './contextnote';

/**
 * Talk mode's request for a spoken answer (protocol 1.5's `spoken` flag). It rides in the message's own <context>
 * block, never the system prompt or the tool schemas: those are the cached prefix and must stay byte-identical
 * whether or not the owner is talking (CLAUDE.md, "The cache prefix is sacred"). The length is a number because a
 * listener can't skim: "a few short sentences" still left the owner sitting through long answers.
 */
export const SPOKEN_CONTEXT = [
  'The user spoke this message and will hear your reply read aloud.',
  'Reply in one or two short sentences, at most about 40 words, even after a lot of work.',
  'Give only the answer or the outcome: no introduction, recap or closing offer. If you left out something important, say so in a few words.',
  'Go longer only when they ask for more detail, a story or a full explanation.',
  'No tables, code blocks, lists or links unless they ask for them.',
  'Say numbers and file names the way a person would.',
].join('\n');

/** The harness blocks that go in front of a message (`extra`), with the spoken line in them. */
export const withSpokenContext = (extra: string | undefined): string => inContext(extra, SPOKEN_CONTEXT);
