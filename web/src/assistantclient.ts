import type { Method } from '../../src/engine/protocol/intents';
import type { Connection, MethodParams } from './connection';

/**
 * What the page asks of the assistant, by what the owner wants. `request` is the page's Connection.request, which has
 * the owner confirm with their passkey when the engine asks for that.
 *
 * Every one but `get` and `receipts` answers `{ text }`, ready to show. With a `said` beside it nothing was done yet:
 * the owner reads that first, and it goes back with the next press. What the engine refuses is an error with its
 * sentence.
 */

type Request = Connection['request'];
type AssistantMethod = Extract<Method, `assistant.${string}`>;

const ask =
  <M extends AssistantMethod>(method: M) =>
  (request: Request, params: MethodParams<M>) =>
    request(method, params);

export const assistantClient = {
  /** All of the page. Ask again when a frame has a higher `rev` than this gave (Connection.onAssistant). */
  get: (request: Request) => request('assistant.get', {}),
  /** What it did, the newest first; `before` the last of those that are there already, or some by their ids. */
  receipts: ask('assistant.receipts'),
  /** A yes or a no to one card, with the digest and the reason of the card as it was drawn. */
  answer: ask('assistant.answer'),
  /** An answer to a question. */
  reply: ask('assistant.reply'),
  /** Stop on one that waits for its time, Undo on one that is done. */
  takeBack: ask('assistant.takeBack'),
  sendNow: ask('assistant.sendNow'),
  /** Whether it happened, by the owner's own look. */
  settle: ask('assistant.settle'),
  again: ask('assistant.again'),
  /** It shouldn't have done this by itself. */
  wrong: ask('assistant.wrong'),
  pause: ask('assistant.pause'),
  resume: (request: Request) => request('assistant.resume', {}),
  /** Puts an offer away. */
  notNow: ask('assistant.notNow'),
  /** Ends a standing yes. */
  end: ask('assistant.end'),
  /** Go on, for a standing yes whose acts the owner often takes back: only those taken back after it count then. */
  goOn: ask('assistant.goOn'),
  /** Looks at a source again now. */
  refresh: ask('assistant.refresh'),

  // In Quail on the Mac alone: a browser is refused, with a passkey too.

  /** Gives a standing yes, with the sentence of it that the owner read. */
  allow: ask('assistant.allow'),
  renew: ask('assistant.renew'),
  permission: ask('assistant.permission'),
  setUp: ask('assistant.setUp'),
  mailSetup: ask('assistant.mailSetup'),
  phone: ask('assistant.phone'),
} satisfies { [M in AssistantMethod as M extends `assistant.${infer Name}` ? Name : never]: unknown };
