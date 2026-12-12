import type { ReactNode } from 'react';
import type { PromptRequest } from '../store';

/**
 * A slash command's question. A pick lists its items with a Cancel; a confirm shows what it is about (and the patch,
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
  return (
    <section
      className={confirm ? 'prompt prompt-confirm' : 'prompt'}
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
          <ul className="prompt-items">
            {prompt.items.map((item) => (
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
