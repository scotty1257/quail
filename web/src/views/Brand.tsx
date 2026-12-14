import { Button } from '@astryxdesign/core/Button';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import {
  BookOpenText,
  Bug,
  FileDiff,
  FileText,
  Globe,
  History,
  type LucideIcon,
  MessageSquare,
  Newspaper,
  SpellCheck,
  TextSearch,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { modelName } from '../modelname';
import { rememberedModels } from '../modelpicker';
import { HomeBird } from './HomeBird';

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
const SUGGESTION_ICON: Record<string, LucideIcon> = {
  'what did we work on last week?': History,
  'find the failing test here and fix it': Bug,
  'search the web for … and cite what you find': Globe,
  'explain how … works in this repo': TextSearch,
  'review my uncommitted changes': FileDiff,
  'summarise the documents in this folder': FileText,
  'proofread … and keep it in my voice': SpellCheck,
  'research … and write it up with sources': BookOpenText,
};

/**
 * The icon that leads a suggested prompt's row or chip, so the prompts read as a set and not as loose lines: its own
 * from the table, and a speech bubble for a prompt the table does not know yet.
 */
export function suggestionIcon(text: string): LucideIcon {
  return SUGGESTION_ICON[text] ?? MessageSquare;
}

/** The prompts a mode suggests: code's and work's own, and the general ones for every other mode or none. */
export function suggestionsFor(mode?: string): string[] {
  if (mode === 'code') return CODE_SUGGESTIONS;
  return mode === 'work' ? WORK_SUGGESTIONS : SUGGESTIONS;
}

/** The line over the prompts: what to ask for, which in work mode is writing, editing and research. */
export function emptyLine(mode?: string): string {
  return mode === 'work'
    ? 'Ask Quail to write, edit or research something, or type / for commands.'
    : 'Ask Quail something, or type / for commands.';
}

/**
 * What an empty conversation shows: the bird (its egg spins in the corner of the chat area), the version, then mode
 * and model, then the folder (each left out when unknown; the folder is cut from the start because its end says
 * which project), a line saying what to do, and the suggested prompts (both follow the mode). The terminal's header
 * card, redrawn for a browser. The model is named as the model buttons name it, with the id it is routed on in its
 * tooltip.
 */
export function EmptyConversation({
  version,
  mode,
  model,
  cwd,
  onPick,
}: {
  version?: string;
  mode?: string;
  model?: string;
  cwd?: string;
  onPick: (text: string) => void;
}): ReactNode {
  return (
    <div className="empty-conversation">
      <HomeBird />
      <Text type="large">{version ? `Quail v${version}` : 'Quail'}</Text>
      {(mode || model) && (
        <Text type="supporting">
          {mode}
          {mode && model && ' · '}
          {/* Words alone, so Astryx makes them a tab stop: the keyboard reaches the tooltip too. */}
          {model && <Tooltip content={model}>{modelName(model, rememberedModels()?.models)}</Tooltip>}
        </Text>
      )}
      {cwd && (
        <Text type="supporting" className="empty-folder">
          <bdi>{cwd}</bdi>
        </Text>
      )}
      <Text type="supporting">{emptyLine(mode)}</Text>
      <Suggestions mode={mode} onPick={onPick} />
    </div>
  );
}

/**
 * A mode's suggested prompts as list rows, each led by a small muted icon. Choosing one hands its text to `onPick`;
 * nothing is sent. The icons are decoration: a row is named by its words.
 */
export function Suggestions({
  onPick,
  disabled,
  mode,
}: {
  onPick: (text: string) => void;
  disabled?: boolean;
  /** The conversation's mode. */
  mode?: string;
}): ReactNode {
  return (
    <List aria-label="Suggested prompts" className="suggestions">
      {suggestionsFor(mode).map((text) => {
        const Glyph = suggestionIcon(text);
        return (
          <ListItem
            key={text}
            label={text}
            startContent={<Glyph className="suggestion-icon" aria-hidden />}
            isDisabled={disabled}
            onClick={() => onPick(text)}
          />
        );
      })}
    </List>
  );
}

/**
 * Home's suggestions: one row of chips that wraps, today's briefing first, then the mode's prompts. A chip is a
 * secondary button cut at the large pixel corner (Covey's chip), led by a small muted icon that is decoration, so each
 * is named by its words. The briefing opens a chat of its own (`onBriefing`); a prompt hands its text to `onPick` and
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
  const chips = [
    { text: "Today's briefing", Glyph: Newspaper, press: onBriefing },
    ...suggestionsFor(mode).map((text) => ({ text, Glyph: suggestionIcon(text), press: () => onPick(text) })),
  ];
  return (
    <ul aria-label="Suggestions" className="suggestion-chips">
      {chips.map(({ text, Glyph, press }) => (
        <li key={text}>
          <Button
            className="pix-l"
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
