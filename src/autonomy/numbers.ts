/**
 * The fixed numbers of the assistant. Judgement, not measured, and in code on purpose: a number in the settings is one
 * more thing to understand on the first day. What the owner may want to change is in config.toml.
 */
export const NUMBERS = {
  /** The Reminders list, the calendar and the Notes folder it writes to by itself. It makes them on first use. */
  own: 'Quail',
  /** The most it does in 24 hours without asking, of everything. */
  actionsPerDay: 40,
  /** The most interruptions in 24 hours. No more for what is serious: that would make a limit of 0 one of 3. */
  nudges: { day: 6 },
  /** How long something waits before it goes out: while its standing yes is on trial, and once it is trusted. */
  holdMs: { trial: 600_000, trusted: 120_000 },
  /** A held row this late means that nobody was here to stop it, so its hold starts again. */
  lateMs: 120_000,
  /** What the owner said yes to is done up to this late after a crash; later it asks again. */
  yesLateMs: 600_000,
  /** What was set for a time goes out up to this late, when the Mac slept through it; later it asks again. */
  setLateMs: 4 * 3_600_000,
  /**
   * How long a card waits, a yes to sending lasts, and a yes to what can be undone. `around`: how long before its end a
   * standing yes can be kept, and after its end allowed again.
   */
  days: { card: 7, sends: 90, undoes: 365, around: 14 },
  /** Cards from one run, and in all. */
  cards: { run: 3, all: 12 },
  /** How long the text of mails, events and messages is kept, and a background conversation. */
  keepDays: 30,
  /** On this Mac's model: how long no chat has worked before a run starts, by who waits for it. */
  quietMs: { owner: 0, person: 120_000, nobody: 600_000 },
  /** A job that was cut off this often is given up. */
  stops: 5,
  /** Dollars. `kept`: the last of the day's money, for sorting and for answers somebody waits for. */
  usd: { run: 0.5, kept: 0.5, unknown: 0.05 },
  /** A row that came this long after the thing itself is old: no news. */
  oldMs: 24 * 3_600_000,
} as const;
