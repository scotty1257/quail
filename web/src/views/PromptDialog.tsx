import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Heading } from '@astryxdesign/core/Heading';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type KeyboardEvent, type ReactNode, useState } from 'react';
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
 * A slash command's question. A pick lists its items with a Cancel, and a long one (every model /model can switch to)
 * has a search box where Enter takes the first match; a confirm shows what it is about (and the patch,
 * for /rewind) with its answers as buttons. The answer goes to whichever tab asked; every tab closes the dialog when
 * prompt.closed arrives. `null` cancels.
 */
export function PromptDialog({
  prompt,
  onAnswer,
}: {
  prompt: PromptRequest;
  onAnswer: (value: string | null) => void;
}): ReactNode {
  const confirm = prompt.type === 'confirm';
  const [query, setQuery] = useState('');
  const searchable = !confirm && prompt.items.length > SEARCH_FROM;
  const shown = searchable ? filterPickItems(prompt.items, query) : prompt.items;
  return (
    <Card
      className="prompt"
      role="dialog"
      aria-label={prompt.title}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === 'Escape') onAnswer(null);
      }}
    >
      <Heading level={2}>{prompt.title}</Heading>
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
