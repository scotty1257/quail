/**
 * The protocol version this build speaks. A hello with another major is refused, because the frame shapes differ
 * between majors; the minor only grows by adding optional fields.
 */
export const PROTOCOL = { major: 1, minor: 2 } as const;

/**
 * The largest frame, in UTF-8 bytes, newline excluded. Both ends refuse bigger lines (the app and the helper must
 * agree, so the Swift decoder reads this same number from the ready frame's limits).
 */
export const MAX_FRAME_BYTES = 1_048_576;

/**
 * What an engine can offer. A hello that requires anything else is refused, naming the missing capability. `hub`
 * (1.1) is the session hub's: many conversations, attach and replay, prompts. The stdio helper doesn't offer it.
 */
export const CAPABILITIES = ['session', 'turn', 'decision', 'commands', 'hub'] as const;

/** What the one-conversation stdio helper offers in its ready frame. */
export const HELPER_CAPABILITIES = CAPABILITIES.filter((c) => c !== 'hub');
