import { inContext } from './contextnote';

/**
 * Talk mode's request for a spoken answer (protocol 1.5's `spoken` flag). It rides in the message's own <context>
 * block, never the system prompt or the tool schemas: those are the cached prefix and must stay byte-identical
 * whether or not the owner is talking (CLAUDE.md, "The cache prefix is sacred").
 */
export const SPOKEN_CONTEXT = [
  'The user spoke this message and will hear your reply read aloud.',
  'Answer in a few short spoken sentences: no tables, code blocks, lists or links unless they ask for them.',
  'Say numbers and file names the way a person would.',
].join('\n');

/** The harness blocks that go in front of a message (`extra`), with the spoken line in them. */
export const withSpokenContext = (extra: string | undefined): string => inContext(extra, SPOKEN_CONTEXT);
