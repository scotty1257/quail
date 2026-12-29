/**
 * The protocol version this build speaks. A hello with another major is refused, because the frame shapes differ
 * between majors; the minor only grows by adding optional fields.
 */
export const PROTOCOL = { major: 1, minor: 33 } as const;

/**
 * The largest frame, in UTF-8 bytes, newline excluded. Both ends refuse bigger lines (the app and the helper must
 * agree, so the Swift decoder reads this same number from the ready frame's limits).
 */
export const MAX_FRAME_BYTES = 1_048_576;

/**
 * Room to leave in a reply whose size follows its data (a document, a long list) for everything but the data: the
 * frame's own fields, and a request id the hub lengthens with the client's number.
 */
export const REPLY_OVERHEAD_BYTES = 1024;

/**
 * What an engine can offer. A hello that requires anything else is refused, naming the missing capability. `hub`
 * (1.1) is the session hub's: many conversations, attach and replay, prompts. `viewer3d` (1.4) is the 3D viewer's
 * frames and the binary mesh message, which only the hub serves. `voice` (1.5) is speech in and out (the voice.*
 * methods); the hub offers it only when transcription and speech both work on its machine, so a client hides every
 * voice control when a ready frame leaves it out. `mockups` (1.9) is the Mockups pane's frames (mockups.changed and
 * the mockup.* methods), which only the hub serves. The stdio helper offers none of these four.
 */
export const CAPABILITIES = ['session', 'turn', 'decision', 'commands', 'hub', 'viewer3d', 'voice', 'mockups'] as const;

/** One thing an engine can offer. */
export type Capability = (typeof CAPABILITIES)[number];

/** What the one-conversation stdio helper offers in its ready frame. */
export const HELPER_CAPABILITIES = CAPABILITIES.filter(
  (c) => c !== 'hub' && c !== 'viewer3d' && c !== 'voice' && c !== 'mockups',
);

/**
 * The requests that change a conversation and would change it again if they were made twice (1.25), or do harm if they
 * came late: a Stop that arrives after its turn stops the next one, a delete made again deletes a conversation that
 * was continued on another device meanwhile, an undo made again takes back the change before, a scheduled question
 * added or run again (1.30) asks everything twice, and an account or a holding added again (1.33) counts twice. The hub
 * remembers its reply to each, so a client whose connection dropped before that reply asks for it (request.outcome) and
 * never has to guess whether to ask again. Shared by the hub and the browser client.
 */
export const ONCE_METHODS: ReadonlySet<string> = new Set([
  'turn.submit',
  'queue.recall',
  'queue.send',
  'command.invoke',
  'session.revise',
  'decision.answer',
  'turn.interrupt',
  'sessions.delete',
  'memory.undo',
  'schedules.add',
  'schedules.run',
  'money.import',
  'money.account.save',
  'money.holding.save',
]);

/**
 * How long the hub keeps the messages that waited in a deleted conversation, for the page that deleted it and lost the
 * reply (1.25). The owner wanted the conversation gone, so not for longer.
 */
export const DELETED_KEPT_MS = 60_000;

/**
 * The voice methods' limits (1.5), shared by the engine's schemas and the browser client, which cuts what it sends to
 * fit: an append's base64 is at most 512 KiB characters, a clip at most 60 s of 16 kHz audio, and a piece of text to
 * speak at most 200 characters. Caramel-2 says about 18 characters a second, and a frame holds about 8 s of its 48 kHz
 * WAV in base64, so 200 characters (about 11 s) can overflow; the engine then refuses it as tooLarge and the client
 * asks again in halves (web/src/voice/player.ts).
 */
export const VOICE_LIMITS = {
  chunkChars: 512 * 1024,
  maxSeconds: 60,
  sampleRate: 16_000,
  speechChars: 200,
} as const;

/**
 * How long the two texts of a scheduled question may be (1.30), shared by the engine's schemas and the page's form,
 * which says so beside the field.
 */
export const SCHEDULE_LIMITS = { whenChars: 100, questionChars: 4000 } as const;

/**
 * What a bank statement may be on its way to the engine (1.33), shared by the engine and the page, which cuts the text
 * into parts that fit. Sizes are bytes of UTF-8. A part leaves room in its frame for what JSON escapes. An upload is
 * kept in memory only, for `keptMs` after it was last used, and at most `kept` of them for one client.
 */
export const UPLOAD_LIMITS = {
  partBytes: 256 * 1024,
  bytes: 16 * 1024 * 1024,
  parts: 1024,
  kept: 4,
  keptMs: 10 * 60_000,
} as const;

/** What the Money page may send at most (1.33): characters of the texts typed there, and transactions of one edit. */
export const MONEY_LIMITS = { nameChars: 100, noteChars: 1000, searchChars: 200, unitsChars: 40, ids: 1000 } as const;
