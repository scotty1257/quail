import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { TextArea } from '@astryxdesign/core/TextArea';
import { type ReactNode, useEffect, useRef } from 'react';
import type { Picks } from '../../../src/interaction/question';
import { type QuestionBoxes, type Ticks, ticksAnswer, withOption } from '../approval';
import { type Next, useCaretAtEnd, useFocusAfter } from '../focus';
import { watchKeyboardFold } from '../viewport';

/**
 * The answers of a question that takes several options: a box to tick for each, in the model's order, "Something else"
 * with the owner's own words under it, then Send for all of it together, and Skip. ApprovalCard keeps what is ticked,
 * so a lost answer comes back as it was.
 *
 * Only a press on Send or Skip answers. There is no form around the boxes: Enter in a tick box would send one.
 */
export function TickActions({
  boxes,
  ticks,
  labelledBy,
  onTick,
  onAnswer,
}: {
  boxes: QuestionBoxes;
  ticks: Ticks;
  /** The id of the question's own words, which name the group of boxes. */
  labelledBy: string;
  onTick: (ticks: Ticks) => void;
  onAnswer: (answer: { picks: Picks } | { feedback: string } | 'no') => void;
}): ReactNode {
  const somethingElse = useRef<HTMLInputElement>(null);
  const answer = ticksAnswer(ticks);
  const canAnswer = boxes.options.length > 0 || boxes.somethingElse;
  return (
    <>
      {canAnswer && (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame round the boxes.
        <div role="group" aria-labelledby={labelledBy} className="question-ticks">
          {boxes.options.map((option, i) => (
            <CheckboxInput
              key={option}
              className="question-tick"
              label={option}
              value={ticks.options.includes(i + 1)}
              onChange={(on) => onTick(withOption(ticks, i + 1, on))}
            />
          ))}
          {boxes.somethingElse && (
            <CheckboxInput
              ref={somethingElse}
              className="question-tick"
              label="Something else"
              value={ticks.somethingElse}
              onChange={(on) => onTick({ ...ticks, somethingElse: on })}
            />
          )}
          {boxes.somethingElse && ticks.somethingElse && (
            <OwnWords
              words={ticks.words}
              onChange={(words) => onTick({ ...ticks, words })}
              opener={() => somethingElse.current}
            />
          )}
        </div>
      )}
      <div className="approval-actions">
        {canAnswer && (
          <Button variant="primary" label="Send" isDisabled={!answer} onClick={() => answer && onAnswer(answer)} />
        )}
        {boxes.skip && <Button variant="ghost" label="Skip" onClick={() => onAnswer('no')} />}
      </div>
    </>
  );
}

/**
 * The text box under "Something else", there while that is ticked. The owner ticked it to type here, so the box takes
 * the focus, and gives it back to `opener` when it goes.
 */
function OwnWords({
  words,
  onChange,
  opener,
}: {
  words: string;
  onChange: (words: string) => void;
  opener: Next;
}): ReactNode {
  const part = useRef<HTMLDivElement>(null);
  useFocusAfter(part, opener);
  useCaretAtEnd(part);
  // The focus brings up a phone's keyboard, which halves the card and leaves its scroll at the top: the options were
  // in view and the box typed in was not.
  useEffect(() => watchKeyboardFold(() => part.current?.scrollIntoView({ block: 'nearest' })), []);
  return (
    <div ref={part} className="question-words">
      <TextArea
        label="Your answer"
        isLabelHidden
        hasAutoFocus
        value={words}
        rows={1}
        onChange={onChange}
        placeholder="Type your answer"
        // Escape here is the box's, empty as it may be. It must not decline an approval that waits beside the question
        // (approvalKey reads this mark), nor leave a message edit in the composer's column around the card (revise.ts).
        data-keeps-escape=""
        onKeyDown={(e) => {
          if (e.key === 'Escape') e.stopPropagation();
        }}
      />
    </div>
  );
}
