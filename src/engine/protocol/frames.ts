import { z } from 'zod';
import { errorSchema } from './errors';
import { agentEventSchema, controllerSchema } from './events';
import { type Method, methodSchemas, pictureId, pictureMegapixels, pictureQuality, pictureShape } from './intents';
import { CAPABILITIES, MAX_FRAME_BYTES, PROTOCOL } from './version';

const count = z.number().int().nonnegative();
const extensionsSchema = z.record(z.string(), z.unknown());
const requestId = z.string().min(1).max(64);

const helloFrame = z.strictObject({
  kind: z.literal('hello'),
  protocol: z.strictObject({ major: count, minor: count }),
  client: z.strictObject({ name: z.string(), version: z.string() }),
  requires: z.array(z.string()),
  extensions: extensionsSchema.optional(),
});

/**
 * One request shape per method, so a request's params are checked against the schema of the method it names. The
 * major version is not checked here: decodeFrame reports a mismatch as `incompatible`, not `invalid`.
 */
function requestFor<M extends Method>(method: M) {
  return z.strictObject({
    kind: z.literal('request'),
    requestId,
    method: z.literal(method),
    params: methodSchemas[method],
    extensions: extensionsSchema.optional(),
  });
}

const requestFrame = z.discriminatedUnion('method', [
  requestFor('session.open'),
  requestFor('session.snapshot'),
  requestFor('session.share'),
  requestFor('session.close'),
  requestFor('session.diff'),
  requestFor('session.context'),
  requestFor('session.revise'),
  requestFor('turn.submit'),
  requestFor('turn.interrupt'),
  requestFor('session.setAuto'),
  requestFor('queue.recall'),
  requestFor('queue.send'),
  requestFor('decision.answer'),
  requestFor('command.list'),
  requestFor('command.invoke'),
  requestFor('copy.done'),
  requestFor('session.attach'),
  requestFor('request.outcome'),
  requestFor('session.live'),
  requestFor('prompt.answer'),
  requestFor('image.read'),
  requestFor('sessions.list'),
  requestFor('sessions.inspect'),
  requestFor('sessions.rename'),
  requestFor('sessions.pin'),
  requestFor('sessions.seen'),
  requestFor('sessions.delete'),
  requestFor('memory.list'),
  requestFor('memory.add'),
  requestFor('memory.edit'),
  requestFor('memory.forget'),
  requestFor('memory.restore'),
  requestFor('memory.undo'),
  requestFor('memory.history'),
  requestFor('memory.people'),
  requestFor('memory.profile'),
  requestFor('episodes.list'),
  requestFor('todos.set'),
  requestFor('config.fields'),
  requestFor('config.set'),
  requestFor('thinking.get'),
  requestFor('thinking.set'),
  requestFor('tune.get'),
  requestFor('tune.set'),
  requestFor('tune.reload'),
  requestFor('schedules.list'),
  requestFor('schedules.add'),
  requestFor('schedules.run'),
  requestFor('schedules.remove'),
  requestFor('money.overview'),
  requestFor('money.transactions'),
  requestFor('money.edit'),
  requestFor('money.unpair'),
  requestFor('money.pair'),
  requestFor('money.account.save'),
  requestFor('money.account.remove'),
  requestFor('money.balance'),
  requestFor('money.budget'),
  requestFor('money.holding.save'),
  requestFor('money.holding.remove'),
  requestFor('money.rules'),
  requestFor('money.rule.remove'),
  requestFor('money.upload'),
  requestFor('money.preview'),
  requestFor('money.import'),
  requestFor('money.imports'),
  requestFor('money.undo'),
  requestFor('money.suggest'),
  requestFor('money.layout'),
  requestFor('doctor.run'),
  requestFor('stats.get'),
  requestFor('models.list'),
  requestFor('models.unload'),
  requestFor('files.complete'),
  requestFor('projects.list'),
  requestFor('projects.clone'),
  requestFor('projects.remove'),
  requestFor('projects.glance'),
  requestFor('projects.pin'),
  requestFor('projects.egg'),
  requestFor('extensions.list'),
  requestFor('extensions.get'),
  requestFor('extensions.skill.save'),
  requestFor('extensions.skill.delete'),
  requestFor('extensions.mcp.save'),
  requestFor('extensions.mcp.remove'),
  requestFor('extensions.enable'),
  requestFor('extensions.restart'),
  requestFor('viewer.mesh'),
  requestFor('viewer.snapshot'),
  requestFor('viewer.camera'),
  requestFor('viewer.clip'),
  requestFor('viewer.select'),
  requestFor('viewer.flag'),
  requestFor('voice.transcribe.start'),
  requestFor('voice.transcribe.append'),
  requestFor('voice.transcribe.finish'),
  requestFor('voice.transcribe.cancel'),
  requestFor('voice.synthesize'),
  requestFor('mockup.html'),
  requestFor('mockup.picture'),
  requestFor('mockup.open'),
  requestFor('mockup.pick'),
  requestFor('mockup.point'),
  requestFor('mockup.keep'),
  requestFor('assistant.get'),
  requestFor('assistant.receipts'),
  requestFor('assistant.answer'),
  requestFor('assistant.reply'),
  requestFor('assistant.takeBack'),
  requestFor('assistant.sendNow'),
  requestFor('assistant.settle'),
  requestFor('assistant.again'),
  requestFor('assistant.wrong'),
  requestFor('assistant.pause'),
  requestFor('assistant.resume'),
  requestFor('assistant.notNow'),
  requestFor('assistant.allow'),
  requestFor('assistant.renew'),
  requestFor('assistant.end'),
  requestFor('assistant.goOn'),
  requestFor('assistant.refresh'),
  requestFor('assistant.permission'),
  requestFor('assistant.setUp'),
  requestFor('assistant.mailSetup'),
  requestFor('assistant.phone'),
  requestFor('assistant.nudge.react'),
  requestFor('assistant.nudge.draft'),
  requestFor('assistant.want.add'),
  requestFor('assistant.want.end'),
  requestFor('assistant.tone.set'),
  requestFor('assistant.tone.end'),
  requestFor('assistant.digest'),
  requestFor('pictures.list'),
  requestFor('pictures.draw'),
  requestFor('pictures.again'),
  requestFor('pictures.stop'),
  requestFor('pictures.remove'),
  requestFor('pictures.read'),
]);

const readyFrame = z.strictObject({
  kind: z.literal('ready'),
  protocol: z.strictObject({ major: count, minor: count }),
  /** `instance` (1.25, hub) is this start of the engine's own id: another one knows nothing of requests made to it. */
  engine: z.strictObject({ version: z.string(), instance: z.string().min(1).optional() }),
  capabilities: z.array(z.string()),
  limits: z.strictObject({ maxFrameBytes: count }),
  extensions: extensionsSchema.optional(),
});

const rejectFrame = z.strictObject({
  kind: z.literal('reject'),
  error: z.strictObject({ code: z.literal('incompatible'), message: z.string() }),
  extensions: extensionsSchema.optional(),
});

const replyFrame = z.discriminatedUnion('ok', [
  z.strictObject({
    kind: z.literal('reply'),
    requestId,
    ok: z.literal(true),
    result: z.record(z.string(), z.unknown()),
    extensions: extensionsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('reply'),
    requestId,
    ok: z.literal(false),
    error: errorSchema,
    extensions: extensionsSchema.optional(),
  }),
]);

/**
 * An event frame carries one body: an AgentEvent (`event`) or a session-level change (`controller`). The refinement
 * rejects a frame with both or neither.
 *
 * `at` (1.3) is when the frame's body happened, in milliseconds since 1970: every live frame carries it, and a line
 * replayed from a saved conversation carries the time of the message it stands for, when that message was saved
 * with one. A client shows it beside the message; a frame without it has no time to show.
 */
const eventFrame = z
  .strictObject({
    kind: z.literal('event'),
    sessionId: z.string().min(1),
    seq: z.number().int().min(1),
    turnId: z.string().optional(),
    at: count.optional(),
    extensions: extensionsSchema.optional(),
    event: agentEventSchema.optional(),
    controller: controllerSchema.optional(),
  })
  .refine((frame) => (frame.event === undefined) !== (frame.controller === undefined), {
    message: 'an event frame carries exactly one of event or controller',
  });

/**
 * Whether a conversation is running, or waiting for its owner (1.19): what the hub sends every client when either
 * changes, followed or not, so a list can mark conversations no window shows. State alone: never a word of the
 * conversation. `waiting` is an approval or a question the owner has not answered. `unseen` (1.30) is a reply that no
 * page has shown its owner; it is left out when there is none, and each frame says all three.
 */
const liveFrame = z.strictObject({
  kind: z.literal('live'),
  sessionId: z.string().min(1),
  running: z.boolean(),
  waiting: z.boolean(),
  unseen: z.literal(true).optional(),
  extensions: extensionsSchema.optional(),
});

/**
 * The saved conversations changed (1.25): one was pinned, renamed or deleted, or closed for a delete or a removed
 * project, by any client. The hub sends it to every client once the change is made, so each reads its list again.
 * `deleted` holds the whole ids of those that are gone for good, which a window may be showing.
 */
const savedFrame = z.strictObject({
  kind: z.literal('saved'),
  deleted: z.array(z.string().min(1)),
  extensions: extensionsSchema.optional(),
});

/**
 * How the assistant that works by itself stands (1.33), for the badge of every client. The hub sends it to every
 * client, at most twice a second, when something changed. It has no word of the owner's in it: a client that shows more
 * reads assistant.get again when `rev` is higher than the one it drew. `waiting` counts cards and questions. `told` (1.40)
 * is how many things quail said that the owner has not answered; absent is none.
 */
export const assistantFrame = z.strictObject({
  kind: z.literal('assistant'),
  rev: count,
  state: z.enum(['off', 'starting', 'working', 'paused', 'elsewhere']),
  waiting: count,
  held: count,
  told: count.optional(),
  recording: z.array(z.enum(['screen', 'demonstration', 'call', 'live'])),
  extensions: extensionsSchema.optional(),
});

/** What a picture and a job say of the words. `promptCut`: they were longer (PICTURE_LIMITS), and this is the start. */
const words = { prompt: z.string(), promptCut: z.literal(true).optional() };

/** A picture of the library (1.35), as src/images/library.ts keeps it. Its bytes come with pictures.read. */
const pictureView = z.strictObject({
  id: pictureId,
  ...words,
  shape: pictureShape,
  quality: pictureQuality,
  megapixels: pictureMegapixels.optional(),
  width: count,
  height: count,
  seed: count,
  /** When it was done, and how many milliseconds it took. */
  at: count,
  ms: count,
  /** The id of the picture in the library that it was edited from, which may be gone. */
  from: pictureId.optional(),
  /** Whether the picture it was edited from is kept with it. */
  hasSource: z.literal(true).optional(),
});

/** A picture that is drawn, waits for that, or ended in the last hour (1.35). */
const pictureJobView = z.strictObject({
  id: z.string().min(1),
  ...words,
  shape: pictureShape,
  quality: pictureQuality,
  megapixels: pictureMegapixels.optional(),
  /** It changes a picture that was given with it, so its words alone would draw something else. */
  isEdit: z.literal(true).optional(),
  state: z.enum(['waiting', 'drawing', 'done', 'failed', 'stopped']),
  /** Only while it is drawn. `preview` is the picture as far as it is, a small PNG in base64. */
  progress: z
    .strictObject({
      stage: z.enum(['starting', 'reading', 'drawing', 'finishing']),
      step: count.optional(),
      steps: count.optional(),
      secondsLeft: count.optional(),
      preview: z.string().optional(),
    })
    .optional(),
  /** Why it failed, and what to do. */
  error: z.string().optional(),
  /** Once it is done. */
  picture: pictureView.optional(),
});

/**
 * The pictures being drawn on this Mac (1.35). The hub sends it to the desktop app's own windows alone, at most twice a
 * second, when one of the jobs changed. First the one that is drawn, then those that wait, then those that ended, the
 * latest first; the last ones are left out when there are too many for the frame.
 */
const picturesFrame = z.strictObject({
  kind: z.literal('pictures'),
  jobs: z.array(pictureJobView),
  extensions: extensionsSchema.optional(),
});

const logFrame = z.strictObject({
  kind: z.literal('log'),
  level: z.enum(['debug', 'info', 'warn', 'error']),
  text: z.string(),
  extensions: extensionsSchema.optional(),
});

/** Each frame schema by its `kind`. decodeFrame picks the schema from the kind, so errors name the real problem. */
const framesByKind = {
  hello: helloFrame,
  request: requestFrame,
  ready: readyFrame,
  reject: rejectFrame,
  reply: replyFrame,
  event: eventFrame,
  live: liveFrame,
  saved: savedFrame,
  assistant: assistantFrame,
  pictures: picturesFrame,
  log: logFrame,
};

/** Every frame, in either direction. */
export const frameSchema = z.union([
  framesByKind.hello,
  framesByKind.request,
  framesByKind.ready,
  framesByKind.reject,
  framesByKind.reply,
  framesByKind.event,
  framesByKind.live,
  framesByKind.saved,
  framesByKind.assistant,
  framesByKind.pictures,
  framesByKind.log,
]);

export type Frame = z.infer<typeof frameSchema>;

/** A voice.* request (1.5): speech in and out, which needs no conversation. */
export type VoiceRequest = Extract<Frame, { kind: 'request'; method: `voice.${string}` }>;

/** Whether a request is one of the voice methods, which the hub serves only while it offers the `voice` capability. */
export function isVoiceRequest(frame: Extract<Frame, { kind: 'request' }>): frame is VoiceRequest {
  return frame.method.startsWith('voice.');
}

/** A request about the assistant that works by itself (1.33), which needs no conversation. */
export type AssistantRequest = Extract<Frame, { kind: 'request'; method: `assistant.${string}` }>;

/** Whether a request is one of the assistant's methods, which only the hub serves. */
export function isAssistantRequest(frame: Extract<Frame, { kind: 'request' }>): frame is AssistantRequest {
  return frame.method.startsWith('assistant.');
}

/** What the assistant's frame says (1.33). */
export type AssistantFrame = z.infer<typeof assistantFrame>;

/** A request about the pictures drawn on this Mac (1.35), which needs no conversation. */
export type PicturesRequest = Extract<Frame, { kind: 'request'; method: `pictures.${string}` }>;

/** Whether a request is one of the pictures' methods, which the hub serves for the desktop app's own windows. */
export function isPicturesRequest(frame: Extract<Frame, { kind: 'request' }>): frame is PicturesRequest {
  return frame.method.startsWith('pictures.');
}

export type PictureView = z.infer<typeof pictureView>;
export type PictureJobView = z.infer<typeof pictureJobView>;
export type PicturesFrame = z.infer<typeof picturesFrame>;

/** The result of decoding one line: the frame, or why it was refused. */
export type DecodeResult =
  | { ok: true; frame: Frame }
  | { ok: false; code: 'tooLarge' | 'invalid' | 'incompatible'; message: string };

/** Keeps messages to one short line; the Swift app shows them as they are. */
const MAX_MESSAGE_CHARS = 200;

/**
 * Decodes one line of the stdio protocol. Never throws: the helper and the app both call it on untrusted bytes, and a
 * malformed frame is an answer, not a crash. A hello from another major, or one that requires a capability the helper
 * lacks, is `incompatible` even though its shape is valid, so the user is told to update rather than to fix a bug.
 */
export function decodeFrame(line: string): DecodeResult {
  try {
    return decodeOrExplain(line);
  } catch {
    return invalid('The frame could not be read.');
  }
}

function decodeOrExplain(line: string): DecodeResult {
  if (new TextEncoder().encode(line).byteLength > MAX_FRAME_BYTES) {
    return { ok: false, code: 'tooLarge', message: `A frame may be at most ${MAX_FRAME_BYTES} bytes.` };
  }
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return invalid('The frame is not valid JSON.');
  }
  const kind = kindOf(json);
  if (kind === undefined) return invalid('Every frame is a JSON object with a "kind".');
  if (!Object.hasOwn(framesByKind, kind)) return invalid(`Unknown frame kind "${kind}".`);

  const parsed = framesByKind[kind as keyof typeof framesByKind].safeParse(json);
  if (!parsed.success) return invalid(describeFirstIssue(parsed.error.issues));
  const frame = parsed.data;
  if (frame.kind === 'hello') {
    const incompatibility = helloIncompatibility(frame);
    if (incompatibility !== undefined) return { ok: false, code: 'incompatible', message: incompatibility };
  }
  return { ok: true, frame };
}

function invalid(message: string): DecodeResult {
  return { ok: false, code: 'invalid', message: message.slice(0, MAX_MESSAGE_CHARS) };
}

/** The `kind` of a JSON object, or undefined for anything else (an array, null, a number, a missing kind). */
function kindOf(json: unknown): string | undefined {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
  const kind = (json as { kind?: unknown }).kind;
  return typeof kind === 'string' ? kind : undefined;
}

/**
 * The path and the rule of the first issue, on one line: "params.cwd: must be an absolute path". A rule that is a
 * whole sentence is written for the owner (`typed` in intents.ts), who knows no params: it comes alone.
 */
function describeFirstIssue(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  const issue = issues[0];
  if (issue === undefined) return 'The frame does not match the protocol.';
  const where = issue.path.map(String).join('.');
  return where === '' || issue.message.endsWith('.') ? issue.message : `${where}: ${issue.message}`;
}

/** The reason a hello can't be served, or undefined when it can. */
function helloIncompatibility(hello: { protocol: { major: number }; requires: string[] }): string | undefined {
  if (hello.protocol.major !== PROTOCOL.major) {
    return `This app speaks desktop protocol ${hello.protocol.major}; the bundled engine speaks ${PROTOCOL.major}. Reinstall Quail.app so they match.`;
  }
  const missing = hello.requires.find((capability) => !(CAPABILITIES as readonly string[]).includes(capability));
  if (missing !== undefined) {
    return `The app needs the engine capability "${missing}", which this engine lacks. Update Quail so the app and the engine match.`;
  }
  return undefined;
}
