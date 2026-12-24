import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Heading } from '@astryxdesign/core/Heading';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { watchDismiss } from '../dismiss';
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
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = words.length
    ? items.filter((item) => {
        const text = `${item.label} ${item.hint ?? ''}`.toLowerCase();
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
 * has a search box where Enter takes the first match; a confirm shows what it is about (and the patch,
 * for /rewind) with its answers as buttons. The answer goes to whichever tab asked; every tab closes the dialog when
 * prompt.closed arrives. `null` cancels, and so does Escape wherever the focus is; a press on the page outside a pick
 * cancels it too (`cancelsOnOutsidePress`).
 *
 * `later` is how many more questions wait behind this one, which the card says. The next one takes its place, so the
 * second press of a double click is no answer: it was meant for the question before.
 */
export function PromptDialog({
  prompt,
  later = 0,
  onAnswer,
}: {
  prompt: PromptRequest;
  later?: number;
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
        inside: (node) => node instanceof Node && (card.current?.contains(node) ?? false),
        presses,
        onDismiss: () => answer.current(null),
      }),
    [presses],
  );
  return (
    <Card
      ref={card}
      className="prompt"
      role="dialog"
      aria-label={prompt.title}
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
              // The dialog opened because the owner asked to choose, so typing is next.
              hasAutoFocus
              onChange={setQuery}
              onEnter={() => shown[0] && onAnswer(shown[0].value)}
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
