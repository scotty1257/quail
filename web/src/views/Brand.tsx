import { Button } from '@astryxdesign/core/Button';
import type { ReactNode } from 'react';
import {
  type AppIcon,
  Bug,
  ChatBubble,
  ClockRotateRight,
  GitCompare,
  Globe,
  Journal,
  OpenBook,
  Page,
  PageSearch,
  TextBox,
} from '../icons';

/**
 * Prompts worth trying first. Choosing one leaves its text in the composer; the owner sends it. They are prompts
 * only, never a command: the sidebar's Recent list and the Conversations page already reopen a conversation.
 */
export const SUGGESTIONS = ['what did we work on last week?', 'search the web for … and cite what you find'];

/**
 * Prompts worth trying first in a code conversation: the code in its project, where the general ones ask about last
 * week and search the web. Fixing a failing test is Code's alone, since a chat has no files.
 */
export const CODE_SUGGESTIONS = [
  'find the failing test here and fix it',
  'explain how … works in this repo',
  'review my uncommitted changes',
];

/**
 * Prompts worth trying first in a work conversation: documents and research in its folder, where the general ones ask
 * about last week and search the web.
 */
export const WORK_SUGGESTIONS = [
  'summarise the documents in this folder',
  'proofread … and keep it in my voice',
  'research … and write it up with sources',
];

/** The icon before each suggested prompt, by its text: what the prompt is about, at a glance. */
const SUGGESTION_ICON: Record<string, AppIcon> = {
  'what did we work on last week?': ClockRotateRight,
  'find the failing test here and fix it': Bug,
  'search the web for … and cite what you find': Globe,
  'explain how … works in this repo': PageSearch,
  'review my uncommitted changes': GitCompare,
  'summarise the documents in this folder': Page,
  'proofread … and keep it in my voice': TextBox,
  'research … and write it up with sources': OpenBook,
};

/**
 * The icon that leads a suggested prompt's row or chip, so the prompts read as a set and not as loose lines: its own
 * from the table, and a speech bubble for a prompt the table does not know yet.
 */
export function suggestionIcon(text: string): AppIcon {
  return SUGGESTION_ICON[text] ?? ChatBubble;
}

/** The prompts a mode suggests: code's and work's own, and the general ones for every other mode or none. */
export function suggestionsFor(mode?: string): string[] {
  if (mode === 'code') return CODE_SUGGESTIONS;
  return mode === 'work' ? WORK_SUGGESTIONS : SUGGESTIONS;
}

/**
 * An empty conversation's one line, by its mode: what quail is ready for, as a short question in its voice (plain,
 * sentence case, the serif's own apostrophe), short enough for one line of the display face on a phone.
 */
export function emptyLine(mode?: string): string {
  if (mode === 'code') return 'What are we building?';
  if (mode === 'work') return 'What are we writing?';
  if (mode === 'ask') return 'What would you like to know?';
  return 'What’s on your mind?';
}

/**
 * What an empty conversation shows over its composer: one line in the display face (emptyLine), the two centred
 * together in the page (app.css) until the first message moves the composer to its place at the foot. The bird and
 * the suggested prompts are home's; the mode, model and folder are in the status line and the top bar already.
 */
export function EmptyConversation({ mode }: { mode?: string }): ReactNode {
  return (
    <div className="empty-conversation">
      <p className="empty-line">{emptyLine(mode)}</p>
    </div>
  );
}

/**
 * Home's suggestions: one row of chips that wraps, today's briefing first (except in Code), then the mode's prompts. A chip is a
 * secondary button (Covey's chip), led by a small muted icon that is decoration, so each is named by its words. The briefing opens a chat of its own (`onBriefing`); a prompt hands its text to `onPick` and
 * nothing is sent.
 */
export function SuggestionChips({
  onPick,
  onBriefing,
  disabled,
  mode,
}: {
  onPick: (text: string) => void;
  onBriefing: () => void;
  disabled?: boolean;
  /** The mode home's picker is on. */
  mode?: string;
}): ReactNode {
  // The briefing is a chat about the owner's day, so Code, which is for a project, leaves it out.
  const briefing = mode === 'code' ? [] : [{ text: "Today's briefing", Glyph: Journal, press: onBriefing }];
  const chips = [
    ...briefing,
    ...suggestionsFor(mode).map((text) => ({ text, Glyph: suggestionIcon(text), press: () => onPick(text) })),
  ];
  return (
    <ul aria-label="Suggestions" className="suggestion-chips">
      {chips.map(({ text, Glyph, press }) => (
        <li key={text}>
          <Button
            variant="secondary"
            label={text}
            icon={<Glyph className="suggestion-icon" aria-hidden />}
            isDisabled={disabled}
            onClick={press}
          />
        </li>
      ))}
    </ul>
  );
}
