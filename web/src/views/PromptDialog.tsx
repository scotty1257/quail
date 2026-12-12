import { type ReactNode, useState } from 'react';
import type { PromptRequest } from '../store';
import { InlineField } from './page';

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
    <section
      className={confirm ? 'prompt prompt-confirm glass' : 'prompt glass'}
      role="dialog"
      aria-label={prompt.title}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onAnswer(null);
      }}
    >
      <h2>{prompt.title}</h2>
      {prompt.body && <p>{prompt.body}</p>}
      {prompt.patch && <pre className="code">{prompt.patch}</pre>}
      {confirm ? (
        <div className="approval-choices">
          {prompt.items.map((item) => (
            <button key={item.value} type="button" onClick={() => onAnswer(item.value)}>
              {item.label}
            </button>
          ))}
        </div>
      ) : (
        <>
          {searchable && (
            <InlineField label="Search">
              <input
                type="search"
                className="prompt-search"
                placeholder={`${prompt.items.length} to choose from`}
                value={query}
                // biome-ignore lint/a11y/noAutofocus: the dialog opened because the owner asked to choose; typing is next
                autoFocus
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && shown[0]) onAnswer(shown[0].value);
                }}
              />
            </InlineField>
          )}
          {searchable && shown.length === 0 && <p className="muted">Nothing matches {query}.</p>}
          <ul className="prompt-items">
            {shown.map((item) => (
              <li key={item.value}>
                <button type="button" onClick={() => onAnswer(item.value)}>
                  <span>{item.label}</span>
                  {item.hint && <span className="menu-hint">{item.hint}</span>}
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="quiet" onClick={() => onAnswer(null)}>
            Cancel
          </button>
        </>
      )}
    </section>
  );
}
