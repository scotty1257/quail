import { type Answer, createDesk, mayGrant, type Surface, settleAfterStart, type Told } from '../autonomy/desk';
import { type Config, readConfig } from '../config';
import type { AssistantView, EffectView } from '../interaction/assistant';
import { A_MOMENT_MS, workingOn } from '../interaction/assistantcard';
import { Troubles } from '../keeper/troubles';
import type { Keeper, SourceName } from '../keeper/types';
import { type MailHost, mailHost } from '../mail/account';
import { configPath } from '../paths';
import { within } from '../util/within';
import type { ErrorCode } from './protocol/errors';
import type { AssistantFrame, AssistantRequest } from './protocol/frames';
import type { AssistantTold, MethodResult, RequestOutcome } from './protocol/results';
import { MAX_FRAME_BYTES, RECEIPTS_AT_ONCE, REPLY_OVERHEAD_BYTES } from './protocol/version';

/**
 * The assistant's methods and its frame, over the desk (src/autonomy/desk.ts), which is the only door to its rows.
 * Security-sensitive: `on`, where the owner is, comes from the hub, which knows it from the connection. Nothing in a
 * request says it. The desk refuses what may not be done from there; what the desk doesn't do itself is refused here.
 */

// The settings' code asks the same thing of a client (NEEDS_STRONG in data.ts), and may not load the desk itself.
export { isStrong } from '../autonomy/desk';

/**
 * Whether the assistant is switched on, by config.toml: the quail that does its work goes by that, and may be another
 * one than this. A file that can't be read may say so.
 */
export function mayBeOn(): boolean {
  try {
    return readConfig(configPath()).assistant.on;
  } catch {
    return true;
  }
}

/** The settings that are the assistant's own, which its page shows while it is off too. */
const ITS_OWN = /^(assistant\.|sources\.|share\.|models\.assistant$)/;

/** The keeper of this process, as far as this needs it. Only the engine of Quail.app has one. */
export type OwnKeeper = Pick<Keeper, 'state' | 'poke' | 'lookAt'>;

interface AssistantParts {
  config: Config;
  /** Absent: quail web, which shows that the assistant works on the Mac. */
  keeper?: OwnKeeper;
  /** Whether there is a page to hear the frame. Reading the rows for nobody would be for nothing. */
  isHeard(): boolean;
  tell(frame: AssistantFrame): void;
}

/** How often the pages are told that something changed, at most. */
export const FRAME_EVERY_MS = 500;

/** What only the owner in front of the Mac may do: a standing yes, a question of macOS's, a password, a phone's key. */
const AT_THE_MAC: ReadonlySet<AssistantRequest['method']> = new Set([
  'assistant.allow',
  'assistant.renew',
  'assistant.permission',
  'assistant.setUp',
  'assistant.mailSetup',
  'assistant.phone',
]);

const ONLY_AT_THE_MAC = 'You can do that in Quail on your Mac.';
/** What quail web says of an assistant that isn't there. */
export const WORKS_ON_THE_MAC = 'The assistant works on your Mac. Here you can answer what it asks, and talk.';
const NO_SERVER = 'That is not a server, such as mail.example.com or mail.example.com:993.';
const NO_PERMISSIONS_YET = "Quail can't have macOS ask you yet. Allow it in System Settings, under Privacy & Security.";
const NO_PHONE_YET = "Quail can't be reached from a phone yet.";

/** How long signing in to the owner's mail servers may take, both ways. As long as `quail mail setup` waits. */
const MAIL_PATIENCE_MS = 90_000;
/** How long an engine that stops waits for what the owner had it begin. Less than the app waits for its engine. */
const LAST_ACTS_MS = 8_000;

const ok = (result: Record<string, unknown>): RequestOutcome => ({ ok: true, result });
const refused = (code: ErrorCode, message: string): RequestOutcome => ({ ok: false, error: { code, message } });

/**
 * What the desk said, as a reply. What the owner has to read first (`said`) is no error: an error has no room for it,
 * and the page shows it with the button to press again.
 */
function outcomeOf(told: Told): RequestOutcome {
  const { text } = told;
  if (told.ok) return ok({ text } satisfies AssistantTold);
  if (told.needsPasskey) return refused('needsPasskey', text);
  if (told.said === undefined) return refused('invalid', text);
  return ok({ text, said: told.said } satisfies AssistantTold);
}

export class AssistantService {
  private readonly desk;
  private readonly keeper?: OwnKeeper;
  /** What the owner began here and that has no end yet. */
  private readonly acts = new Set<Promise<void>>();
  private readonly closing = new AbortController();
  private closed?: Promise<void>;
  private frameTimer?: NodeJS.Timeout;
  private lastFrame = 0;
  private toldRev?: number;

  constructor(private readonly parts: AssistantParts) {
    const { config, keeper } = parts;
    this.keeper = keeper;
    this.desk = createDesk(
      config,
      () => {
        keeper?.poke('row');
        this.changed();
      },
      () => keeper?.state,
    );
  }

  /** Whether the assistant works in this process, so that its switches do anything. */
  isHere(): boolean {
    return this.keeper !== undefined;
  }

  /** Serves one request of the owner's, who is at `on`. It never throws: a failure is a sentence. */
  async serve(on: Surface, frame: AssistantRequest): Promise<RequestOutcome> {
    if (AT_THE_MAC.has(frame.method) && !mayGrant(on)) return refused('untrusted', ONLY_AT_THE_MAC);
    try {
      return await this.answerTo(on, frame);
    } catch (e) {
      return refused('unavailable', `Quail couldn't do that: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async answerTo(on: Surface, frame: AssistantRequest): Promise<RequestOutcome> {
    const { desk } = this;
    switch (frame.method) {
      case 'assistant.get':
        return ok(viewThatFits(this.view()));
      case 'assistant.receipts':
        return ok(receiptsThatFit(desk.receipts(frame.params), frame.params.ids !== undefined));
      case 'assistant.answer': {
        const { id, digest, ...answer } = frame.params;
        return this.inAMoment(id, () => desk.answer(id, digest, answer as Answer, on));
      }
      case 'assistant.reply':
        return outcomeOf(desk.reply(frame.params.question, frame.params.answer, on));
      // Waited for to its end: a row says that something was put back, and not why it couldn't be.
      case 'assistant.takeBack':
        return outcomeOf(await this.followed(desk.takeBack(frame.params.id, on)));
      case 'assistant.sendNow':
        return this.inAMoment(frame.params.id, () => desk.sendNow(frame.params.id, on));
      case 'assistant.settle':
        return outcomeOf(desk.settle(frame.params.id, frame.params.happened, on));
      case 'assistant.again':
        return outcomeOf(desk.again(frame.params.id, on));
      case 'assistant.wrong':
        return outcomeOf(desk.wrong(frame.params.id, on));
      case 'assistant.pause':
        return outcomeOf(desk.pause(frame.params));
      case 'assistant.resume':
        return this.andPoke('resume', desk.resume(on));
      case 'assistant.notNow':
        return outcomeOf(desk.notNow(frame.params.effect, frame.params.forGood === true));
      case 'assistant.allow': {
        const { said, ...from } = frame.params;
        return outcomeOf(desk.allow(from, on, said));
      }
      case 'assistant.renew':
        return outcomeOf(desk.renew(frame.params.grant, on));
      case 'assistant.end':
        return outcomeOf(desk.end(frame.params.grant));
      case 'assistant.goOn':
        return outcomeOf(desk.goOn(frame.params.grant));
      case 'assistant.refresh':
        return this.lookAgain(frame.params.source);
      case 'assistant.setUp': {
        const { outcome, choice, from, by, said } = frame.params;
        const travel = from === undefined || by === undefined ? undefined : { from, by };
        return this.andPoke('setting', desk.setUp(outcome, choice, on, travel, said));
      }
      case 'assistant.mailSetup':
        return this.followed(this.setUpMail(frame.params));
      case 'assistant.permission':
        return refused('unavailable', NO_PERMISSIONS_YET);
      case 'assistant.phone':
        return refused('unavailable', NO_PHONE_YET);
    }
  }

  /** The page. Without a keeper there is an assistant all the same: the one on the owner's Mac. */
  private view(): AssistantView {
    const view = this.desk.view();
    return this.isHere() ? view : { ...view, state: 'elsewhere', status: WORKS_ON_THE_MAC };
  }

  /** The desk's answer. The keeper is told what it can't see from a row when the owner had their way. */
  private andPoke(why: 'resume' | 'setting', told: Told): RequestOutcome {
    if (told.ok) this.keeper?.poke(why);
    return outcomeOf(told);
  }

  /**
   * What came of an act on a row or, when that takes longer than a moment, that it goes on. A command may take half an
   * hour, and no page should wait for it: what came of it is in the row, and every page hears when that changes.
   */
  private async inAMoment(id: number, act: () => Promise<Told>): Promise<RequestOutcome> {
    const ms = this.desk.takes(id);
    const told = await within(A_MOMENT_MS, this.followed(act()));
    return told ? outcomeOf(told) : ok({ text: workingOn(ms, 'Quitting Quail') } satisfies AssistantTold);
  }

  /** `act`, which the engine waits for when it stops. */
  private followed<T>(act: Promise<T>): Promise<T> {
    const isOver = () => void this.acts.delete(ended);
    const ended: Promise<void> = act.then(isOver, isOver);
    this.acts.add(ended);
    return act;
  }

  private lookAgain(name: SourceName): RequestOutcome {
    const { state, status, sources } = this.view();
    if (!this.keeper) return refused('unavailable', WORKS_ON_THE_MAC);
    if (state !== 'working' && state !== 'starting') return refused('invalid', status);
    const source = sources.find((s) => s.name === name);
    if (!source?.on) return refused('invalid', `Quail doesn't look there now. Turn ${source?.label ?? 'it'} on first.`);
    this.keeper.lookAt(name);
    return ok({ text: 'Quail looks again.' } satisfies AssistantTold);
  }

  /**
   * Signs in to the owner's mail account and saves it. The password goes there and nowhere else: whatever breaks is
   * told without its own words, which could have it.
   */
  private async setUpMail(o: {
    address: string;
    password: string;
    user?: string;
    imap?: string;
    smtp?: string;
  }): Promise<RequestOutcome> {
    const { address, password, user } = o;
    const [imap, smtp] = [serverAt(o.imap, 993), serverAt(o.smtp, 465)];
    if (imap === 'none' || smtp === 'none') return refused('invalid', NO_SERVER);
    const signal = AbortSignal.any([AbortSignal.timeout(MAIL_PATIENCE_MS), this.closing.signal]);
    try {
      const { setUpMail } = await import('../mail/setup');
      const { ok: isSetUp, text } = await setUpMail({ address, password, user, imap, smtp, signal });
      return this.andPoke('setting', { ok: isSetUp, text });
    } catch {
      return refused(
        'unavailable',
        "Quail couldn't set your mail up. Try again, or type quail mail setup in a terminal.",
      );
    }
  }

  // What every page hears

  /**
   * A setting was saved. The keeper reads them, and the page shows some. While the assistant is off the others are
   * nothing to it: reading its page would write the mark of its records, for an owner who may never want one.
   */
  settingSaved(key: string): void {
    this.keeper?.poke('setting');
    if (ITS_OWN.test(key) || mayBeOn()) this.changed();
  }

  /**
   * Has the pages told that there is something new to read. Not at once: whoever calls may be in the middle of a
   * transaction, and a hundred changes are one to a page.
   */
  changed(): void {
    if (this.frameTimer || this.closing.signal.aborted) return;
    // Never longer than that, also when the clock was set back.
    const wait = Math.min(FRAME_EVERY_MS, Math.max(0, this.lastFrame + FRAME_EVERY_MS - Date.now()));
    this.frameTimer = setTimeout(() => {
      this.frameTimer = undefined;
      this.lastFrame = Date.now();
      this.sendFrame();
    }, wait);
    this.frameTimer.unref();
  }

  /** The numbers alone: a page asks for the rest, and the frame goes to each one there is. */
  private sendFrame(): void {
    if (!this.parts.isHeard()) return;
    let view: AssistantView;
    try {
      view = this.view();
    } catch {
      return; // A database that is locked for now. The next change tells them.
    }
    const { rev, state, waiting, questions, held, recording } = view;
    if (rev === this.toldRev) return;
    this.toldRev = rev;
    const counts = { waiting: waiting.length + questions.length, held: held.length };
    this.parts.tell({ kind: 'assistant', rev, state, ...counts, recording });
  }

  /**
   * Tells nobody anything any more, and waits a while for what the owner had it begin: cut off, nobody knows its end.
   * Every call gets the same wait.
   */
  close(): Promise<void> {
    this.closing.abort();
    clearTimeout(this.frameTimer);
    this.closed ??= within(LAST_ACTS_MS, Promise.all(this.acts)).then(() => undefined);
    return this.closed;
  }
}

/** A mail server as typed, with the usual port when it has none; undefined for nothing typed, 'none' for no server. */
function serverAt(typed: string | undefined, port: number): MailHost | 'none' | undefined {
  const text = typed?.trim();
  if (!text) return undefined;
  return mailHost(text) ?? mailHost(`${text}:${port}`) ?? 'none';
}

// What one frame has room for

const MOST_BYTES = MAX_FRAME_BYTES - REPLY_OVERHEAD_BYTES;
/** With the comma behind it. */
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value)) + 1;

/** The lists of the page that can be long, each in the order in which its rows matter. */
const LISTS = ['waiting', 'questions', 'held', 'unknown', 'grants', 'ended', 'offers'] as const;

/**
 * The page, without the last rows of its largest list, and then the next, when it is too much for one frame. A row is
 * there whole or not at all, since the owner says yes to what they read. Those behind come when the first are dealt
 * with.
 */
function viewThatFits(view: AssistantView): MethodResult<'assistant.get'> {
  let over = bytesOf(view) - MOST_BYTES;
  if (over <= 0) return { view };
  const rows = LISTS.map((name) => ({ name, sizes: (view[name] as readonly unknown[]).map(bytesOf) }));
  const all = rows.map((list) => ({ ...list, bytes: list.sizes.reduce((sum, size) => sum + size, 0) }));
  let leftOut = 0;
  while (over > 0) {
    const largest = all.reduce((a, b) => (b.bytes > a.bytes ? b : a));
    const last = largest.sizes.pop();
    if (last === undefined) break;
    largest.bytes -= last;
    over -= last;
    leftOut++;
  }
  const kept = Object.fromEntries(all.map(({ name, sizes }) => [name, view[name].slice(0, sizes.length)]));
  return { view: { ...view, ...kept }, leftOut };
}

/** As many receipts as one frame has room for, from the first on. `isNamed`: these were asked for, so none is older. */
function receiptsThatFit(all: EffectView[], isNamed: boolean): MethodResult<'assistant.receipts'> {
  let room = MOST_BYTES;
  const cut = all.findIndex((e) => {
    room -= bytesOf(e);
    return room < 0;
  });
  // One at least, or whoever asks for those behind it would never get past it.
  const receipts = cut === -1 ? all : all.slice(0, Math.max(1, cut));
  const hasMore = receipts.length < all.length || (!isNamed && all.length === RECEIPTS_AT_ONCE);
  return { receipts, ...(hasMore && { more: true }) };
}

/** How long after its start a quail looks after what another left when it died, and how long until it looks again. */
export const SETTLE_AFTER_MS = 5 * 60_000;

/**
 * A while after this process began to serve: looks whether what a quail had begun when it died was done. With the
 * assistant off too, when no keeper does it: the owner said yes to it, and waits to hear. An act that began just before
 * can't be told yet by then, so it looks again until none is left without an end. Gives what cancels it.
 */
export function settleOnceStarted({ changed, log }: { changed(): void; log(line: string): void }): () => void {
  const troubles = new Troubles(log);
  let isCancelled = false;
  let timer: NodeJS.Timeout;
  const look = async () => {
    let isLeft = true;
    await troubles.during('Quail could not look after what was left undone', async () => {
      const came = await settleAfterStart(Date.now());
      isLeft = came.isLeft;
      if (came.changed) changed();
    });
    if (isLeft && !isCancelled) lookLater();
  };
  const lookLater = () => {
    timer = setTimeout(look, SETTLE_AFTER_MS);
    timer.unref();
  };
  lookLater();
  return () => {
    isCancelled = true;
    clearTimeout(timer);
  };
}
