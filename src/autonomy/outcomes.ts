import type { SourceName } from '../keeper/types';
import type { DataKind } from './label';

/** One thing the owner can want on the first day. One answer sets everything it needs. */
export interface Outcome {
  readonly name: 'day' | 'mail';
  /** The question. `${where}` is filled in by code: "anthropic/claude-sonnet-5", "the model on this Mac". */
  readonly asks: string;
  readonly sources: readonly SourceName[];
  /** The data a model has to see for it. */
  readonly shows: readonly DataKind[];
  readonly starters: readonly string[];
}

export const OUTCOMES: readonly Outcome[] = [
  {
    name: 'day',
    asks: 'Tell me when to leave, what moved and what overlaps. Your calendar then goes to ${where}.',
    sources: ['calendar', 'reminders'],
    shows: ['calendar'],
    starters: ['reminders', 'events', 'todos'],
  },
  {
    name: 'mail',
    asks: 'Draft answers to my mail. Your mail then goes to ${where}.',
    sources: ['mail'],
    shows: ['mail'],
    starters: ['drafts'],
  },
];

/** What setup knows when it is asked whether an answer would work. */
export interface SetUp {
  /** The model this outcome's runs use, and whether it runs somewhere else. */
  readonly model: { readonly name: string; readonly hosted: boolean };
  readonly shared: readonly DataKind[];
  readonly on: readonly SourceName[];
  /** Sources that can't be read now, with what to do about it (SourceHealth.said). */
  readonly broken: { readonly [K in SourceName]?: string };
}

/** Why this outcome would do nothing as things are, naming what is missing. Undefined: it works. */
export function missing(o: Outcome, s: SetUp): string | undefined {
  const off = o.sources.find((x) => !s.on.includes(x));
  if (off) return `Quail may not look at your ${off} yet.`;
  const broken = o.sources.map((x) => s.broken[x]).find((x) => x !== undefined);
  if (broken) return broken;
  const kept = s.model.hosted ? o.shows.find((k) => !s.shared.includes(k)) : undefined;
  if (kept) return `Your ${kept} may not go to ${s.model.name}. Allow it, or choose a model on this Mac.`;
  return undefined;
}
