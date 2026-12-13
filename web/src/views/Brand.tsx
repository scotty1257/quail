import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import type { ReactNode } from 'react';
import { Bird } from './Bird';

/** Prompts worth trying first. Choosing one leaves its text in the composer; the owner sends it. */
export const SUGGESTIONS = [
  'what did we work on last week?',
  'find the failing test here and fix it',
  'search the web for … and cite what you find',
  '/resume',
];

/**
 * What an empty conversation shows: the bird (its egg spins in the corner of the chat area), the version, then mode
 * and model, then the folder (each left out when unknown; the folder is cut from the start because its end says
 * which project), a line saying what to do, and the suggested prompts. The terminal's header card, redrawn for a
 * browser.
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
      <Bird size="lg" />
      <Text type="large">{version ? `Quail v${version}` : 'Quail'}</Text>
      {facts && <Text type="supporting">{facts}</Text>}
      {cwd && (
        <Text type="supporting" className="empty-folder">
          <bdi>{cwd}</bdi>
        </Text>
      )}
      <Text type="supporting">Ask Quail something, or type / for commands.</Text>
      <Suggestions onPick={onPick} />
    </div>
  );
}

/** Suggested prompts as list rows. Choosing one hands its text to `onPick`; nothing is sent. */
export function Suggestions({ onPick, disabled }: { onPick: (text: string) => void; disabled?: boolean }): ReactNode {
  return (
    <List aria-label="Suggested prompts" className="suggestions">
      {SUGGESTIONS.map((text) => (
        <ListItem key={text} label={text} isDisabled={disabled} onClick={() => onPick(text)} />
      ))}
    </List>
  );
}
