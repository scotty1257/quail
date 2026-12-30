/** `start`: how much gladder or less glad than usual the owner is to hear of this kind (gladOf). */
export const NUDGE_KINDS = {
  leave: { start: 1.2, plural: 'reminders to leave' },
  want: { start: 1.6, plural: 'things you asked for' },
  moved: { start: 1, plural: 'changes to your day' },
  clash: { start: 0.8, plural: 'events that overlap' },
  reply: { start: 0, plural: 'mail that wants an answer' },
  date: { start: 0, plural: 'dates in your mail' },
  money: { start: 0, plural: 'bills and payments' },
  follow: { start: 0, plural: 'mail nobody answered, or that came back' },
  news: { start: -0.5, plural: 'other news' },
} as const;
export type NudgeKind = keyof typeof NUDGE_KINDS;
/** The kinds a model may use, in tell(). The others are made by code. */
export const MODEL_KINDS = ['reply', 'date', 'money', 'want', 'news'] as const;
