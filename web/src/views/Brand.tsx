import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import {
  BookOpenText,
  Bug,
  FileText,
  Globe,
  History,
  type LucideIcon,
  MessageSquare,
  SpellCheck,
  SquareSlash,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { HomeBird } from './HomeBird';

/** Prompts worth trying first. Choosing one leaves its text in the composer; the owner sends it. */
export const SUGGESTIONS = [
  'what did we work on last week?',
  'find the failing test here and fix it',
  'search the web for … and cite what you find',
  '/resume',
];

/**
 * Prompts worth trying first in a work conversation: documents and research in its folder, where the general four
 * offer to fix a failing test.
 */
export const WORK_SUGGESTIONS = [
  'summarise the documents in this folder',
  'proofread … and keep it in my voice',
  'research … and write it up with sources',
  '/resume',
];

/** The icon before each suggested prompt, by its text: what the prompt is about, at a glance. */
const SUGGESTION_ICON: Record<string, LucideIcon> = {
  'what did we work on last week?': History,
  'find the failing test here and fix it': Bug,
  'search the web for … and cite what you find': Globe,
  'summarise the documents in this folder': FileText,
  'proofread … and keep it in my voice': SpellCheck,
  'research … and write it up with sources': BookOpenText,
};

/**
 * The icon that leads a suggested prompt's row, so the prompts read as a list and not as loose lines: its own from
 * the table, a slash in a square for a command, and a speech bubble for a prompt the table does not know yet.
 */
export function suggestionIcon(text: string): LucideIcon {
  if (text.startsWith('/')) return SquareSlash;
  return SUGGESTION_ICON[text] ?? MessageSquare;
}

/** The prompts a mode suggests: work mode's own, and the general four for every other mode or none. */
export function suggestionsFor(mode?: string): string[] {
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
 * card, redrawn for a browser.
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
  const facts = [mode, model].filter(Boolean).join(' · ');
  return (
    <div className="empty-conversation">
      <HomeBird />
      <Text type="large">{version ? `Quail v${version}` : 'Quail'}</Text>
      {facts && <Text type="supporting">{facts}</Text>}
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
  /** The conversation's mode, or the one home's picker is on. */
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
