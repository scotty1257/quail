/**
 * The protocol version this build speaks. A hello with another major is refused, because the frame shapes differ
 * between majors; the minor only grows by adding optional fields.
 */
export const PROTOCOL = { major: 1, minor: 0 } as const;

/**
 * The largest frame, in UTF-8 bytes, newline excluded. Both ends refuse bigger lines (the app and the helper must
 * agree, so the Swift decoder reads this same number from the ready frame's limits).
 */
export const MAX_FRAME_BYTES = 1_048_576;

/** What the helper can do. A hello that requires anything else is refused, naming the missing capability. */
export const CAPABILITIES = ['session', 'turn', 'decision', 'commands'] as const;
