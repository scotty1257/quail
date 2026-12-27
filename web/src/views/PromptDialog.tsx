import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Heading } from '@astryxdesign/core/Heading';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { folded } from '../../../src/store/match';
import { composerAsks } from '../composerask';
import { watchDismiss } from '../dismiss';
import { focusQuestion, isChord, nextAnswer, typesWord } from '../questionfocus';
import type { PromptRequest } from '../store';

type PickItem = PromptRequest['items'][number];

/** Above this many items a pick gets a search box: /model lists every OpenRouter model, several hundred. */
const SEARCH_FROM = 12;
/** The most items a pick shows at once; typing narrows the rest. */
const SHOWN = 50;

/**
 * The items whose label or hint contains every word of `query`, ignoring case, in their order, at most SHOWN of
 * them. An empty query is the first SHOWN.
 */
export function filterPickItems(items: readonly PickItem[], query: string): PickItem[] {
  const words = folded(query).split(/\s+/).filter(Boolean);
  const matches = words.length
    ? items.filter((item) => {
        const text = folded(`${item.label} ${item.hint ?? ''}`);
        return words.every((w) => text.includes(w));
      })
    : items;
  return matches.slice(0, SHOWN);
}

/**
 * Whether a press outside the card cancels this question. A list to pick from (/model, /resume) does: leaving it is
 * its Cancel, and the card is not a modal, so the page behind it looks pressable. A confirm does not: it stands
 * before files are overwritten (/undo, /rewind) and the owner may select or scroll the transcript while reading its
 * patch, so it waits for one of its own answers or for Escape.
 */
export function cancelsOnOutsidePress(prompt: PromptRequest): boolean {
  return prompt.type === 'pick';
}

/**
 * A slash command's question. A pick lists its items with a Cancel, and a long one (every model /model can switch to)
 * has a search box where Enter takes the first match of what is typed; a confirm shows what it is about (and the patch,
 * for /rewind) with its answers as buttons. The answer goes to whichever tab asked; every tab closes the dialog when
 * prompt.closed arrives. `null` cancels, and so does Escape wherever the focus is; a press on the page outside a pick
 * cancels it too (`cancelsOnOutsidePress`).
 *
 * `later` is how many more questions wait behind this one, which the card says. The next one takes its place, so the
 * second press of a double click is no answer: it was meant for the question before (see also useJustReplaced).
 *
 * The keys are the terminal's: the arrows move through the answers and Enter gives the one that has the focus. A
 * question this page asked for (`asked`) takes the focus as it appears (focusQuestion). A word typed at one is not
 * lost: it goes on in the search box, or without one in the message box.
 */
export function PromptDialog({
  prompt,
  later = 0,
  asked = false,
  onFocused,
  onAnswer,
}: {
  prompt: PromptRequest;
  later?: number;
  asked?: boolean;
  /** The card, or something in it, got the focus (useFocusAfterQuestion). */
  onFocused?: () => void;
  onAnswer: (value: string | null) => void;
}): ReactNode {
  const confirm = prompt.type === 'confirm';
  const [query, setQuery] = useState('');
  const searchable = !confirm && prompt.items.length > SEARCH_FROM;
  const shown = searchable ? filterPickItems(prompt.items, query) : prompt.items;
  const card = useRef<HTMLDivElement>(null);
  // The caller passes a new function on every render, and the transcript renders as a reply streams: the watching
  // must outlive those renders, or a press would lose its start between going down and coming up.
  const answer = useRef(onAnswer);
  answer.current = onAnswer;
  const presses = cancelsOnOutsidePress(prompt);
  useEffect(
    () =>
      watchDismiss({
        target: window,
        // A press in a dialog over the page (the action search) is for that dialog, and leaves the question. So does one
        // on Quote, which only adds to the message box.
        inside: (node) =>
          node instanceof Node &&
          (card.current?.contains(node) === true ||
            (node as Partial<Element>).closest?.('dialog, .quote-button') != null),
        presses,
        onDismiss: () => answer.current(null),
      }),
    [presses],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, as the question appears; it never takes the focus later.
  useEffect(() => focusQuestion(card.current, asked), []);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (isImeKeyEvent(e.nativeEvent)) return;
    const field = card.current?.querySelector('input');
    const typing = field != null && e.target === field;
    const answers = [
      ...(card.current?.querySelector('.prompt-items, .prompt-answers')?.querySelectorAll('button') ?? []),
    ];
    const at = answers.indexOf(e.target as HTMLButtonElement);
    const next = isChord(e) ? undefined : nextAnswer(e.key, { at, count: answers.length, typing });
    if (next !== undefined) {
      e.preventDefault();
      answers[next].focus();
    } else if (!typing && typesWord(e)) {
      // Moved as the key goes down, so the character itself is typed where the focus went.
      if (field) field.focus();
      else composerAsks.ask('focus');
    }
  };

  return (
    <Card
      ref={card}
      className="prompt"
      role="dialog"
      aria-label={prompt.title}
      tabIndex={-1}
      onFocus={onFocused}
      onKeyDown={onKeyDown}
      onClickCapture={(e) => {
        if (e.detail > 1) e.stopPropagation();
      }}
    >
      <Heading level={2}>{prompt.title}</Heading>
      {later > 0 && (
        <Text type="supporting">{`${later} more ${later === 1 ? 'question' : 'questions'} after this one`}</Text>
      )}
      {prompt.body && <Text>{prompt.body}</Text>}
      {prompt.patch && <pre className="code">{prompt.patch}</pre>}
      {confirm ? (
        <div className="prompt-answers">
          {prompt.items.map((item) => (
            <Button key={item.value} variant="secondary" label={item.label} onClick={() => onAnswer(item.value)} />
          ))}
        </div>
      ) : (
        <>
          {searchable && (
            <TextInput
              type="search"
              label="Search"
              placeholder={`${prompt.items.length} to choose from`}
              value={query}
              onChange={setQuery}
              // With nothing typed there is no match to take, only the Enter that ran the command, pressed twice.
              onEnter={() => query.trim() && shown[0] && onAnswer(shown[0].value)}
            />
          )}
          {searchable && shown.length === 0 && <Text type="supporting">Nothing matches {query}.</Text>}
          <List className="prompt-items">
            {shown.map((item) => (
              <ListItem
                key={item.value}
                label={item.label}
                description={item.hint && <Text type="supporting">{item.hint}</Text>}
                onClick={() => onAnswer(item.value)}
              />
            ))}
          </List>
          <Button variant="ghost" label="Cancel" onClick={() => onAnswer(null)} />
        </>
      )}
    </Card>
  );
}
