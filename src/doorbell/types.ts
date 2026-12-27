import type { EffectShown } from '../autonomy/effect';

/** One thing the Mac asks its web server to show, and to ring for. The server keeps it in memory, never on disk. */
export interface Posted {
  /** The effect's digest; `question:<id>`; `nudge:<id>` for something that is only told. */
  name: string;
  what: 'waiting' | 'held' | 'question' | 'told';
  /** The whole card: a yes to a title alone would be a yes to something unseen. */
  shown: EffectShown;
  why?: string;
  because: readonly string[];
  /** Held: when it goes out. */
  due?: number;
  /** Shown until then, and rung for no later. */
  until: number;
  /** Ring now, or at this time even if the Mac sleeps by then ("Time to leave"). Absent: show it, don't ring. */
  ring?: number;
  /** A question's choices. */
  choices?: readonly string[];
  /** For a card or a question: random, made by the Mac, good for one answer. What is signed has it and `name`. */
  nonce?: string;
}

/** What a phone may send back. Nothing in it can give standing authority. */
export type PhoneAnswer =
  | { say: 'pause' }
  | { name: string; say: 'no' | 'stop' }
  /**
   * `signed` is the browser's whole WebAuthn answer. The Mac checks it itself, against a key it knows. A reply is signed
   * too, since quail takes it for the owner's own words.
   */
  | { name: string; say: 'yes'; signed: unknown }
  | { name: string; say: 'reply'; text: string; signed: unknown };

/** The Mac's side: src/doorbell/mac.ts. */
export interface Doorbell {
  /** The whole list, each time it changes. Sending it twice changes nothing. */
  post(cards: readonly Posted[]): void;
  /** The server answered in the last 2 minutes, and it has a phone that took a push in the last 14 days. */
  readonly reaches: boolean;
  stop(): Promise<void>;
}

/** What the phone's passkey signs. Another card, another posting of it or another answer gives another text. */
export const signedText = (p: Pick<Posted, 'name' | 'nonce'>, say: 'yes' | 'reply', text = ''): string =>
  JSON.stringify(['quail', say, p.name, p.nonce ?? '', text]);
