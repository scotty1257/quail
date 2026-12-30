import type { Json } from './digest';
import type { Label } from './label';

/** What the owner reads. Made by code from the arguments, never by the model about them. */
export interface EffectShown {
  /** "Send a mail to ana@example.com". One line; the receipt and the list use it alone. */
  title: string;
  /** To, Subject; Calendar, When, How long. */
  rows: { label: string; value: string }[];
  /** The whole text, never cut. */
  body?: string;
  /** Files that go along. Their hashes are part of what the owner says yes to. */
  files?: readonly FileShown[];
}

/** A file on a card, as src/mail/files.ts read it. */
export interface FileShown {
  name: string;
  /** Its real path. */
  path: string;
  size: number;
  sha256: string;
  /** How a text file begins, at most 1,000 characters. Absent for every other file. */
  start?: string;
}

/** What a tool says a call would do (ToolDef.effect). */
export interface EffectDraft {
  kind: string;
  /**
   * Where it lands, spelled as the contract has it for the kind (01-core.md, 4.1): `to:ana@example.com`, `list:Quail`. A
   * grant covers one spelling, letter for letter.
   */
  scope: string;
  /** Everyone but the owner who will see it, in lower case. [] for what stays with the owner. */
  recipients: readonly string[];
  /**
   * The arguments that count, as `shown` shows them, for a tool that takes others too: the row keeps no more, since the
   * owner would get a second card that says the same for each value of one that does nothing. effect() gives the same
   * draft for them. Absent: all of the call's.
   */
  args?: { readonly [name: string]: Json };
  /** Times in it come from whenSaid(), lengths from minutesSaid() (src/autonomy/said.ts), never from toLocaleString. */
  shown: EffectShown;
  /** No use after this time: an event's start. */
  until?: number;
  /** The label of what it carries, when a row holds it (a draft). Absent: all the session has read. */
  content?: Label;
  /** Not before this time, though the owner said yes: "send it at 8 tomorrow". */
  notBefore?: number;
  /**
   * Why the owner is asked each time, whatever they allowed: "other people may see the list Groceries". In a chat no rule,
   * auto mode or "don't ask again" answers it; in the background it is the reason, and decide() isn't asked.
   */
  asks?: string;
  /**
   * The tool whose call the row keeps, when the call was made through another one: a chat's `assistant` writes a mail
   * as the `mail` tool's call, so the desk, Undo and the performer read it as they read every other mail. `args` are
   * then that tool's. Absent: the tool that was called.
   */
  tool?: string;
}

export type Origin = 'chat' | 'initiative' | 'mission' | 'recall' | 'demonstration' | 'live' | 'tidy';

export type EffectState =
  | 'waiting'
  | 'held'
  | 'sending'
  | 'done'
  | 'failed'
  | 'unknown'
  | 'declined'
  | 'edited'
  | 'stopped'
  | 'expired'
  | 'undone';

export interface Receipt {
  /** Ready to show: "Added to Home: Dentist, Thursday 14:00." */
  text: string;
  /** What undo() and look() need: an event's id, a Message-ID, the path of the copy kept. */
  ref?: Json;
}

/** One row of `effects`, parsed. A row that can't be parsed is never performed (parseEffect). */
export interface EffectRow {
  id: number;
  key: string;
  /** What led to it (EffectSource.cause): the same for each try of one run. */
  cause: string;
  kind: string;
  scope: string;
  recipients: readonly string[];
  tool: string;
  args: { readonly [name: string]: Json };
  digest: string;
  shown: EffectShown;
  control: Label;
  content: Label;
  model: string;
  origin: Origin;
  mission: string | null;
  job: number | null;
  run: string | null;
  session: string | null;
  after: number | null;
  made: number;
  state: EffectState;
  why: string | null;
  expires: number;
  /** EffectDraft.notBefore, frozen like the rest. */
  notBefore: number | null;
  due: number | null;
  decided: number | null;
  decidedBy: 'owner' | 'grant' | 'rule' | null;
  decidedOn: string | null;
  grant: number | null;
  changed: number;
  receipt: Receipt | null;
  wrong: number | null;
}

/** Thrown by act() when it certainly did not happen. Any other error means "maybe". */
export class NotDone extends Error {}

/** How one kind of effect is done. Only src/autonomy/run.ts and desk.ts reach one (test/layering.test.ts). */
export interface Performer {
  /**
   * Why what the owner was shown is out of date, from quail's own database alone: "Ana has written again since this was
   * drafted." Asked before every claim. A yes to a card that says so counts, so what happens after it has to read
   * differently: name when it was. What the owner can't agree to, such as a switch that is off, is for act() to refuse
   * as well (NotDone).
   */
  stale?(e: EffectRow): string | undefined;
  /**
   * Why it shouldn't start this minute, though nothing is wrong: "You are using the Mac." Asked for a due row of a grant.
   * `due` moves on by a minute, for 4 hours at most; then the row waits for the owner, with this as its `why`.
   */
  wait?(e: EffectRow, now: number): string | undefined;
  /** How long act() may take, and whether the screen has to stay on. Absent: 60 s. */
  takes?(e: EffectRow): { ms: number; screen?: true };
  act(e: EffectRow, o: { signal: AbortSignal; now: number }): Promise<Receipt>;
  /** Looks whether it happened, by `e.key`. */
  look(e: EffectRow): Promise<Receipt | 'no' | 'unsure'>;
  /** Takes a done one back. Required for tier `undo`. 'changed': the owner changed it since, so it is left alone. */
  undo?(e: EffectRow): Promise<'undone' | 'changed'>;
  /**
   * Set for a kind that changes only quail's own database: does it inside the transaction that writes `done`, so it
   * can't be half done, and act() is not called.
   */
  inside?(e: EffectRow): Receipt;
  /**
   * The owner has looked at one nobody could tell about, and said whether it happened. Called in the transaction that
   * writes their answer. A receipt makes the row `done`, also for `happened: false`: "Four of twelve rows went out" is not
   * "nothing happened". Absent or undefined: the answer alone decides.
   */
  settled?(e: EffectRow, happened: boolean): Receipt | undefined;
}
