import { Button } from '@astryxdesign/core/Button';
import { ButtonGroup } from '@astryxdesign/core/ButtonGroup';
import { DropdownMenu, type DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TextArea } from '@astryxdesign/core/TextArea';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { Block } from '../../../src/interaction/blocks';
import {
  allowHeld,
  allowKeyName,
  answeredMark,
  answeredText,
  approvalActions,
  approvalCode,
  approvalKey,
  approvalQuestion,
  type ButtonAnswer,
  holdAllow,
  isAllowKey,
  reasonSentence,
  type SplitAction,
} from '../approval';
import { NavArrowDown } from '../icons';
import { folderName } from './page';

type Approval = Extract<Block, { kind: 'approval' }>;

/** An approval answer as decision.answer takes it. */
export type Answer = 'yes' | 'always' | 'project' | 'no' | { feedback: string } | { edit: Record<string, unknown> };

/**
 * Sends an answer to the engine, and says whether it got there: false (or a rejection) when it didn't, and the
 * conversation shows the error, so the card asks again. Getting there is not the engine's answer: the card shows that
 * only when the engine's frame brings it (`block.answer`).
 */
export type SendAnswer = (decisionId: string, answer: Answer) => Promise<boolean>;

/** The answer this card sent, for one decision; `folded` once its buttons have folded away. */
interface Given {
  decisionId: string;
  folded: boolean;
}

/** The page's platform, which the allow key's hint is worded for; none where there is no navigator. */
const platform = (): string => (typeof navigator === 'undefined' ? '' : navigator.platform);

/** Whether the owner asked for reduced motion: then there is no fold to wait for. */
const holdsStill = (): boolean =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * An approval the agent waits on, in a faint box: the question, what would run (or the diff, or the plan), why quail
 * asks even in auto mode, and two split buttons holding exactly the answers the engine offered. Enter never allows
 * from outside the card; Cmd/Ctrl+Enter allows once and Escape declines, for the newest waiting card (`autoFocus`,
 * which owns those window-wide keys, names them on its buttons, and never moves the focus). A card sends one answer:
 * its buttons fold away, and the answered line shows once the engine's frame says how the decision was answered,
 * never before. Answered in another tab or on the Mac, the buttons give way to the answer at once.
 */
export function ApprovalCard({
  block,
  onAnswer,
  autoFocus,
  folder,
}: {
  block: Approval;
  onAnswer: SendAnswer;
  autoFocus: boolean;
  /** The conversation's working folder, which the question names when a command runs there. */
  folder?: string;
}): ReactNode {
  const [open, setOpen] = useState<'edit' | 'feedback'>();
  const [text, setText] = useState('');
  const [given, setGiven] = useState<Given>();
  /**
   * The decision this card has sent an answer for. A ref, set before React draws anything, so a second press in the
   * same moment (a double click, Run then Don't run, a menu item then Ctrl+Enter) finds it and sends nothing.
   */
  const sentFor = useRef<string>(undefined);
  const { decisionId } = block;
  const waiting = block.answer === undefined;
  const mine = given?.decisionId === decisionId ? given : undefined;

  const send = useCallback(
    (answer: Answer) => {
      if (sentFor.current === decisionId) return;
      sentFor.current = decisionId;
      setGiven({ decisionId, folded: holdsStill() });
      const lost = () => {
        if (sentFor.current !== decisionId) return;
        sentFor.current = undefined;
        setGiven(undefined);
      };
      void Promise.resolve(onAnswer(decisionId, answer)).then((reached) => reached || lost(), lost);
    },
    [decisionId, onAnswer],
  );

  useEffect(() => {
    if (!autoFocus || !waiting) return;
    const onKey = (e: KeyboardEvent) => {
      // Sent from here, the card has nothing more to say until the engine's frame comes: the keys go on untouched.
      if (sentFor.current === decisionId) return;
      const answer = approvalKey(e, block, open);
      // Another card's open form holds Allow Once back (holdAllow).
      if (!answer || (answer === 'yes' && allowHeld())) return;
      // Taken here, in the capture phase, the key never reaches a focused button's own keydown as well.
      e.preventDefault();
      e.stopPropagation();
      send(answer);
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, [autoFocus, waiting, open, block, decisionId, send]);

  // With a form open, Cmd/Ctrl+Enter is taken whether or not this card owns the window's keys, and until the engine
  // answers: a key the page leaves alone reaches the app's menu, whose Allow Once would run the command as asked.
  const holding = waiting && open !== undefined;
  useEffect(() => {
    if (!holding) return;
    const release = holdAllow();
    const take = (e: KeyboardEvent) => {
      if (isAllowKey(e)) e.preventDefault();
    };
    addEventListener('keydown', take, true);
    return () => {
      removeEventListener('keydown', take, true);
      release();
    };
  }, [holding]);

  /**
   * Hears the fold finish: when it ends, and when it is cut short (Reduce Motion turned on mid-fold, or the card
   * hidden), which React has no prop for. Either way it is done, so the card never waits on a fold that won't end.
   * An animation inside the fold (a button's own) is not the fold.
   */
  const watchFold = useCallback((fold: HTMLDivElement | null) => {
    if (!fold) return;
    const done = (e: Event) => {
      if (e.target === fold) setGiven((g) => g && { ...g, folded: true });
    };
    for (const type of ['animationend', 'animationcancel']) fold.addEventListener(type, done);
    return () => {
      for (const type of ['animationend', 'animationcancel']) fold.removeEventListener(type, done);
    };
  }, []);

  /** An answer chosen on a button or in a menu: Edit and the note open their forms, which answer only when sent. */
  function choose(answer: ButtonAnswer) {
    if (sentFor.current === decisionId) return;
    if (answer === 'edit' || answer === 'feedback') {
      setOpen(answer);
      setText(answer === 'edit' ? (block.command ?? '') : '');
      return;
    }
    send(answer);
  }

  function sendText() {
    const value = text.trim();
    if (!value) return;
    send(open === 'edit' ? { edit: { command: value } } : { feedback: value });
  }

  // Only the engine's answer settles the card: until its frame says so, a slow or offline link may never deliver ours.
  // An answer given here also waits for its fold, so the line doesn't cut it short.
  const settled = !waiting && (mine === undefined || mine.folded);
  const code = approvalCode(block);
  const { allow, decline } = approvalActions(block);

  return (
    // A named section is a region, which a screen reader lists among the page's landmarks.
    <section
      className={`approval risk-${block.risk}`}
      data-answered={settled ? '' : undefined}
      aria-label={`Approve ${block.tool}`}
    >
      <p className="approval-question">{approvalQuestion(block, folder && folderName(folder))}</p>
      {code !== undefined && <pre className="approval-preview">{code}</pre>}
      {block.reason && <p className="approval-reason">{reasonSentence(block.reason)}</p>}
      {settled ? (
        <AnsweredLine answer={block.answer ?? ''} />
      ) : (
        <div
          ref={watchFold}
          className="approval-fold"
          data-folding={mine ? (open ? 'form' : 'actions') : undefined}
          inert={mine !== undefined}
        >
          <div className="approval-ask">
            {open ? (
              <form
                className="approval-note"
                onSubmit={(e) => {
                  e.preventDefault();
                  sendText();
                }}
              >
                <TextArea
                  label={open === 'edit' ? 'The command to run' : 'What Quail should do instead'}
                  isLabelHidden
                  value={text}
                  rows={open === 'edit' ? 2 : 1}
                  onChange={setText}
                  placeholder={open === 'edit' ? '' : 'Tell Quail what to do instead'}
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
              <div className="approval-actions">
                {allow && (
                  <Split
                    action={allow}
                    variant="primary"
                    keyHint={autoFocus ? allowKeyName(platform()) : undefined}
                    shortcuts="Control+Enter Meta+Enter"
                    onChoose={choose}
                  />
                )}
                {decline && (
                  <Split
                    action={decline}
                    variant="secondary"
                    keyHint={autoFocus ? 'Esc' : undefined}
                    shortcuts="Escape"
                    onChoose={choose}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * One split button: the answer it gives, and a chevron opening the other answers of its kind (SplitAction.more), with
 * none when there are none. On the card that owns the window's keys, the button names its key in a quiet hint, which
 * a screen reader skips: `aria-keyshortcuts` says it instead.
 */
function Split({
  action,
  variant,
  keyHint,
  shortcuts,
  onChoose,
}: {
  action: SplitAction;
  variant: 'primary' | 'secondary';
  keyHint: string | undefined;
  shortcuts: string;
  onChoose: (answer: ButtonAnswer) => void;
}): ReactNode {
  const items: DropdownMenuOption[] = action.more.map((item) =>
    item === 'divider'
      ? { type: 'divider' }
      : { id: item.answer, label: item.label, onClick: () => onChoose(item.answer) },
  );
  return (
    <ButtonGroup label={action.label}>
      <Button
        variant={variant}
        label={action.label}
        aria-keyshortcuts={keyHint ? shortcuts : undefined}
        endContent={
          keyHint && (
            <span className="approval-key" aria-hidden="true">
              {keyHint}
            </span>
          )
        }
        onClick={() => onChoose(action.answer)}
      />
      {items.length > 0 && (
        <DropdownMenu
          placement="below"
          alignment="start"
          items={items}
          renderTrigger={(trigger) => (
            <IconButton variant={variant} label={action.moreLabel} icon={<Icon icon={NavArrowDown} />} {...trigger} />
          )}
        />
      )}
    </ButtonGroup>
  );
}

/** How the approval was answered, after its mark (✓ or ✗), which a screen reader skips: the words say it. */
function AnsweredLine({ answer }: { answer: string }): ReactNode {
  const mark = answeredMark(answer);
  return (
    <p className="approval-answer">
      {mark && <span aria-hidden="true">{`${mark} `}</span>}
      {answeredText(answer)}
    </p>
  );
}
