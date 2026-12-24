import { Button } from '@astryxdesign/core/Button';
import { TextArea } from '@astryxdesign/core/TextArea';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import type { MemoryRecord } from '../../../src/engine/protocol/results';
import { DOUBLE_PRESS_MS } from '../questionfocus';
import type { MemoryActions } from './Memory';
import { ownPress, RisingBanner, RowForm, usePending } from './page';

/** What became of a fact while its form was open: it says something else now, or it is no longer remembered. */
type Since = { kind: 'changed'; text: string } | { kind: 'forgotten' } | { kind: 'replaced' };

/** What the form says about it: what happened, then what the owner can do with the text still in the form. */
function sinceText(since: Since): { title: string; description: string } {
  if (since.kind === 'changed')
    return {
      title: 'This fact changed after you opened it. Your text is not saved.',
      description: `It now says “${since.text}”. Save to replace it with yours, or cancel to keep it.`,
    };
  const what = since.kind === 'forgotten' ? 'forgotten' : 'replaced by a newer one';
  return {
    title: `This fact was ${what} after you opened it. Your text is not saved.`,
    description: 'Save your text as a new fact, or cancel to let it go.',
  };
}

/** Whether a save was refused because the fact is not what the form was opened with, by the engine's code for it. */
export const isOutdated = (e: unknown): boolean =>
  ['stale', 'notFound'].includes(String((e as { code?: unknown } | null)?.code));

/**
 * The form that changes a fact's words. It saves only over the text it was opened with: when the fact says something
 * else by now, the form shows that and the next Save replaces it; when it is no longer remembered, the words can be
 * saved as a new fact. What was typed stays until it is saved or cancelled. `unlisted` says that the page's list came
 * back without the fact, so the form asks what became of it.
 */
export function FactForm({
  memory,
  unlisted,
  actions,
  opener,
  onClose,
  onError,
}: {
  memory: MemoryRecord;
  unlisted: boolean;
  actions: MemoryActions;
  /** The button that opened the form, which has the focus back when it closes. */
  opener: RefObject<HTMLElement | null>;
  onClose: () => void;
  onError: (message: string | undefined) => void;
}): ReactNode {
  const [text, setText] = useState(memory.text);
  /** The fact's text as the owner last saw it here, and so the only one a save may replace. */
  const [was, setWas] = useState(memory.text);
  const [since, setSince] = useState<Since>();
  const [saving, runSave] = usePending();
  const gone = since !== undefined && since.kind !== 'changed';
  /** When the form last said what became of the fact: Save means something else from then on. */
  const saidAt = useRef(Number.NEGATIVE_INFINITY);
  const say = (what: Since) => {
    saidAt.current = performance.now();
    setSince(what);
  };

  const look = async () => {
    const now = await actions.now(memory.uid);
    if (now.status !== 'active') return say({ kind: now.status === 'superseded' ? 'replaced' : 'forgotten' });
    setWas(now.text);
    if (now.text === was) setSince(stillThere);
    else say({ kind: 'changed', text: now.text });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: once each time the fact leaves the list or is back in it.
  useEffect(() => {
    if (!unlisted) setSince(stillThere);
    // When it can't be asked, the next Save finds out.
    else look().catch(() => {});
  }, [unlisted]);

  const save = () => {
    const words = text.trim();
    // The second of two quick presses was made before the owner could read what the form says now.
    if (!words || performance.now() - saidAt.current < DOUBLE_PRESS_MS) return;
    onError(undefined);
    const saved = runSave(async () => {
      try {
        await (gone ? actions.add(words) : actions.edit(memory.uid, words, was));
        onClose();
      } catch (e) {
        if (!isOutdated(e)) throw e;
        // When what the fact says now can't be read either, the refusal's own sentence is what there is to say.
        await look().catch(() => Promise.reject(e));
      }
    });
    saved.catch((e: Error) => onError(e.message));
  };
  const label = gone ? 'Save as a new fact' : 'Save';
  return (
    <RowForm opener={opener} onSave={save} onCancel={onClose}>
      <div className="fact-form">
        {/* The form closes once its text is saved, and what was typed meanwhile would go with it. */}
        <TextArea label="Fact" value={text} onChange={setText} isReadOnly={saving} hasAutoFocus />
        {since && <RisingBanner status="warning" role="alert" collapsible={false} {...sinceText(since)} />}
        <div className="row-actions">
          <Button variant="ghost" label="Cancel" onClick={onClose} />
          <Button
            type="submit"
            variant="primary"
            label={saving ? 'Saving…' : label}
            isDisabled={saving}
            {...ownPress}
          />
        </div>
      </div>
    </RowForm>
  );
}

/** What there is to say about a fact that is remembered: that it was gone no longer holds, that it changed does. */
const stillThere = (since: Since | undefined): Since | undefined => (since?.kind === 'changed' ? since : undefined);
