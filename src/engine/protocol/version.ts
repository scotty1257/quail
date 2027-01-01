/**
 * The protocol version this build speaks. A hello with another major is refused, because the frame shapes differ
 * between majors; the minor only grows by adding optional fields.
 */
export const PROTOCOL = { major: 1, minor: 40 } as const;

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
 * the mockup.* methods), which only the hub serves. `assistant` (1.33) is the assistant that works by itself: its frame
 * and the assistant.* methods, which only the hub serves, on quail web too, where it says that it works on the Mac.
 * `pictures` (1.35) is pictures drawn on this Mac: their frame and the pictures.* methods. The hub offers it only to
 * the desktop app's own windows, where pictures are drawn. The stdio helper offers none of these six.
 */
export const CAPABILITIES = [
  'session',
  'turn',
  'decision',
  'commands',
  'hub',
  'viewer3d',
  'voice',
  'mockups',
  'assistant',
  'pictures',
] as const;

/** One thing an engine can offer. */
export type Capability = (typeof CAPABILITIES)[number];

const HUB_ONLY: readonly Capability[] = ['hub', 'viewer3d', 'voice', 'mockups', 'assistant', 'pictures'];

/** What the one-conversation stdio helper offers in its ready frame. */
export const HELPER_CAPABILITIES = CAPABILITIES.filter((c) => !HUB_ONLY.includes(c));

/**
 * The requests that change a conversation and would change it again if they were made twice (1.25), or do harm if they
 * came late: a Stop that arrives after its turn stops the next one, a delete made again deletes a conversation that
 * was continued on another device meanwhile, an undo made again takes back the change before, and a scheduled question
 * added or run again (1.30) asks everything twice. So does what the owner says to the assistant (1.33): a yes made
 * again reads "already answered", as if something else had answered it, and a Go on made again (1.34) counts the
 * owner's take-backs from then on. A press on something quail said (1.40) made again reads "over already", and a wish
 * would be watched for twice. And a picture asked for again (1.35) takes the Mac from a minute to an hour or more, and an
 * account or a holding added again (1.36) counts twice. The hub remembers its reply to each, so a client whose
 * connection dropped before that reply asks for it (request.outcome) and never has to guess whether to ask again.
 * Shared by the hub and the browser client.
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
  'assistant.answer',
  'assistant.reply',
  'assistant.takeBack',
  'assistant.sendNow',
  'assistant.again',
  'assistant.wrong',
  'assistant.allow',
  'assistant.renew',
  'assistant.goOn',
  'assistant.setUp',
  'assistant.mailSetup',
  'assistant.phone',
  'assistant.nudge.react',
  'assistant.nudge.draft',
  'assistant.want.add',
  'assistant.tone.set',
  'pictures.draw',
  'pictures.again',
  'pictures.remove',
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
 * speak at most 200 characters. The voice says about 16 characters a second at 24 kHz, so a 200-character chunk is
 * about 13 s: some 830 KB of base64 WAV, which fits a frame. One that doesn't (a slow `[voice] speed`) is refused by
 * the engine as tooLarge, and the client asks again in halves (web/src/voice/player.ts).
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
 * What a client may send to have a picture drawn (1.35), shared by the engine's schemas and the page, which makes the
 * picture to edit small enough: its base64 fits one frame beside the longest words, six bytes for each character. The
 * engine cuts longer words, which a tool or the terminal may have drawn from, in what it lists.
 */
export const PICTURE_LIMITS = { promptChars: 8000, imageChars: 960 * 1024 } as const;

/** How many receipts a client may name in one assistant.receipts (1.33), and how many come at a time. */
export const RECEIPTS_AT_ONCE = 50;

/**
 * What a bank statement may be on its way to the engine (1.36), shared by the engine and the page, which cuts the text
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

/** What the Money page may send at most (1.36): characters of the texts typed there, and transactions of one edit. */
export const MONEY_LIMITS = {
  nameChars: 100,
  noteChars: 1000,
  searchChars: 200,
  unitsChars: 40,
  feeChars: 20,
  ids: 1000,
} as const;
