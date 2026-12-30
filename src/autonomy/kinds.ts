/** undo: quail can take it back here. hold: it can't, but it can wait first. ask: always the owner. */
export type Tier = 'undo' | 'hold' | 'ask';

export interface KindSpec {
  tier: Tier;
  /** In a chat too it goes through an effects row. False: there the tool runs as it always did. */
  inChats: boolean;
  /** The most a day for one grant. A grant may allow less, never more. */
  perDay: number;
  /** Follows "Quail may", "to" and "Let quail". */
  words: string;
  /** Each one adds a new thing, so a run that starts again finds its earlier ones by counting them (keyOf). */
  makes?: true;
  /** Why a chat asks before it, for a kind where it isn't that it goes to other people (GOES_OUT). */
  asks?: string;
}

/** Every kind of effect there is. What isn't here can't be proposed, granted or done. */
export const KINDS = {
  'todo.add': { tier: 'undo', inChats: false, perDay: 60, makes: true, words: 'add a to-do' },
  'todo.done': { tier: 'undo', inChats: false, perDay: 60, words: 'tick off a to-do' },
  'note.add': { tier: 'undo', inChats: true, perDay: 30, makes: true, words: 'add a note' },
  'reminder.add': { tier: 'undo', inChats: true, perDay: 30, makes: true, words: 'add a reminder' },
  'reminder.done': { tier: 'undo', inChats: true, perDay: 30, words: 'tick off a reminder' },
  'event.add': { tier: 'undo', inChats: true, perDay: 20, makes: true, words: 'add an event' },
  'event.move': { tier: 'undo', inChats: true, perDay: 10, words: 'move an event' },
  'mail.draft': { tier: 'undo', inChats: true, perDay: 20, makes: true, words: 'leave a draft' },
  'mail.file': { tier: 'undo', inChats: true, perDay: 20, words: 'archive a mail or mark it read' },
  'mail.label': { tier: 'undo', inChats: true, perDay: 20, words: 'label a mail or move it to a folder' },
  'file.write': { tier: 'undo', inChats: false, perDay: 100, words: 'write a file' },
  'file.move': { tier: 'undo', inChats: false, perDay: 20, words: 'move or rename files' },
  'mail.send': { tier: 'hold', inChats: true, perDay: 10, words: 'send a mail' },
  'message.send': { tier: 'hold', inChats: true, perDay: 10, words: 'send a message' },
  'mail.sendFiles': { tier: 'ask', inChats: true, perDay: 0, words: 'send a mail with files' },
  'event.invite': { tier: 'ask', inChats: true, perDay: 0, words: 'invite people to an event' },
  'command.run': { tier: 'ask', inChats: false, perDay: 0, makes: true, words: 'run a command' },
  'memory.save': { tier: 'ask', inChats: false, perDay: 0, makes: true, words: 'remember something' },
  'mission.start': { tier: 'ask', inChats: false, perDay: 0, makes: true, words: 'start a mission' },
  'skill.run': {
    tier: 'hold',
    inChats: true,
    perDay: 20,
    makes: true,
    words: 'do a task you showed it on your screen',
    asks: 'it uses your mouse and keyboard',
  },
  'skill.finish': {
    tier: 'ask',
    inChats: true,
    perDay: 0,
    makes: true,
    words: 'press what cannot be taken back in a task you showed it',
    asks: "it presses something that can't be taken back",
  },
} as const satisfies Record<string, KindSpec>;

export type Kind = keyof typeof KINDS;

/** The spec of a kind, or undefined for a name that isn't one ('toString' included). */
export const specOf = (kind: string): KindSpec | undefined =>
  Object.hasOwn(KINDS, kind) ? KINDS[kind as Kind] : undefined;
