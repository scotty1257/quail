import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { type ReactNode, useEffect, useState } from 'react';
import type { Block } from '../../../src/interaction/blocks';
import { answeredText, approvalButtons, approvalKey, type ButtonAnswer } from '../approval';

type Approval = Extract<Block, { kind: 'approval' }>;

/** An approval answer as decision.answer takes it. */
export type Answer = 'yes' | 'always' | 'project' | 'no' | { feedback: string } | { edit: Record<string, unknown> };

const RISK_TEXT: Record<string, string> = {
  read: 'Reads',
  write: 'Changes files',
  exec: 'Runs a command',
  network: 'Uses the network',
};

/** Yes is the one primary button; declining is destructive; the wider grants and the edit and note flows are quiet. */
const BUTTON_VARIANT: Record<ButtonAnswer, 'primary' | 'secondary' | 'destructive'> = {
  yes: 'primary',
  always: 'secondary',
  project: 'secondary',
  edit: 'secondary',
  feedback: 'secondary',
  no: 'destructive',
};

/** Whether a key press belongs to a text field the owner is typing in, where Escape should not decline. */
function typingIn(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && !!(el as HTMLInputElement).value;
}

/**
 * An approval the agent waits on: what it wants to do, why quail asks, and exactly the answers the engine offered,
 * declining on the left. Enter never allows; Cmd/Ctrl+Enter allows once and Escape declines, for the newest waiting
 * card (`autoFocus`). Answered here, in another tab or on the Mac, the buttons give way to the answer.
 */
export function ApprovalCard({
  block,
  onAnswer,
  autoFocus,
}: {
  block: Approval;
  onAnswer: (decisionId: string, answer: Answer) => void;
  autoFocus: boolean;
}): ReactNode {
  const [open, setOpen] = useState<'edit' | 'feedback'>();
  const [text, setText] = useState('');
  const waiting = block.answer === undefined;

  useEffect(() => {
    if (!autoFocus || !waiting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (open || typingIn(e.target))) return;
      const answer = approvalKey(e, block);
      if (!answer) return;
      e.preventDefault();
      e.stopPropagation();
      onAnswer(block.decisionId, answer);
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, [autoFocus, waiting, open, block, onAnswer]);

  function choose(answer: string) {
    if (answer === 'edit' || answer === 'feedback') {
      setOpen(answer);
      setText(answer === 'edit' ? (block.command ?? '') : '');
      return;
    }
    onAnswer(block.decisionId, answer as Answer);
  }

  function sendText() {
    const value = text.trim();
    if (!value) return;
    onAnswer(block.decisionId, open === 'edit' ? { edit: { command: value } } : { feedback: value });
  }

  return (
    <Card
      className={`approval risk-${block.risk}`}
      data-waiting={waiting ? '' : undefined}
      role="region"
      aria-label={`Approve ${block.tool}`}
    >
      <p className="approval-what">
        <span className="tool-name">{block.tool}</span> {block.label}
      </p>
      <Text as="p" type="supporting">
        {RISK_TEXT[block.risk] ?? block.risk}
        {block.reason && <>. quail asks because it {block.reason}</>}
      </Text>
      {block.preview && <pre className="approval-preview">{block.preview}</pre>}
      {!waiting ? (
        <p className="approval-answer">{answeredText(block.answer ?? '')}</p>
      ) : open ? (
        <form
          className="approval-note"
          onSubmit={(e) => {
            e.preventDefault();
            sendText();
          }}
        >
          <TextArea
            label={open === 'edit' ? 'The command to run' : 'What quail should do instead'}
            isLabelHidden
            value={text}
            rows={open === 'edit' ? 2 : 1}
            onChange={setText}
            placeholder={open === 'edit' ? '' : 'Tell quail what to do instead'}
          />
          <div className="approval-choices">
            <Button variant="ghost" label="Back" onClick={() => setOpen(undefined)} />
            <Button
              type="submit"
              variant={open === 'edit' ? 'primary' : 'destructive'}
              label={open === 'edit' ? 'Run the edited command' : 'Decline with this note'}
              isDisabled={!text.trim()}
            />
          </div>
        </form>
      ) : (
        <div className="approval-choices">
          {approvalButtons(block).map((b) => (
            <Button
              key={b.answer}
              variant={BUTTON_VARIANT[b.answer]}
              label={b.label}
              onClick={() => choose(b.answer)}
            />
          ))}
        </div>
      )}
      {waiting && !open && autoFocus && <p className="approval-keys">Ctrl+Enter allows once. Esc declines.</p>}
    </Card>
  );
}
