import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import type { Block } from '../../../src/interaction/blocks';
import {
  type ApprovalButton,
  allowHeld,
  answeredMark,
  answeredText,
  approvalButtons,
  approvalKey,
  type ButtonAnswer,
  holdAllow,
  isAllowKey,
  keysHint,
  listKey,
  riskLine,
} from '../approval';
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

/** The answer this card sent, for one decision; `folded` once its answers have folded away. */
interface Given {
  decisionId: string;
  answer: ButtonAnswer;
  folded: boolean;
}

/** The button an answer was given with: its own, or Edit or the note for one that carries words. */
const shownAs = (answer: Answer): ButtonAnswer =>
  typeof answer === 'string' ? answer : 'edit' in answer ? 'edit' : 'feedback';

/** The page's platform, which the keys' hint is worded for; none where there is no navigator. */
const platform = (): string => (typeof navigator === 'undefined' ? '' : navigator.platform);

/** Whether the owner asked for reduced motion: then there is no blink and no fold to wait for. */
const holdsStill = (): boolean =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * An approval the agent waits on: what it wants to do, why quail asks, and exactly the answers the engine offered, as
 * the terminal's numbered list. Enter never allows from outside the list; Cmd/Ctrl+Enter allows once and Escape
 * declines, for the newest waiting card (`autoFocus`, which owns those window-wide keys and never moves the focus).
 * A card sends one answer: its pick blinks and the answers fold away, and the answered line shows once the engine's
 * frame says how the decision was answered, never before. Answered in another tab or on the Mac, the answers give way
 * to the answer at once.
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
  /** The conversation's working folder, which the line under the call names when the call happens there. */
  folder?: string;
}): ReactNode {
  const [open, setOpen] = useState<'edit' | 'feedback'>();
  const [text, setText] = useState('');
  const [given, setGiven] = useState<Given>();
  /**
   * The decision this card has sent an answer for. A ref, set before React draws anything, so a second press in the
   * same moment (a double click, Yes then No, Ctrl+Enter during the blink) finds it and sends nothing.
   */
  const sentFor = useRef<string>(undefined);
  const whatId = useId();
  const { decisionId } = block;
  const waiting = block.answer === undefined;
  const mine = given?.decisionId === decisionId ? given : undefined;

  const send = useCallback(
    (answer: Answer) => {
      if (sentFor.current === decisionId) return;
      sentFor.current = decisionId;
      setGiven({ decisionId, answer: shownAs(answer), folded: holdsStill() });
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
      // Taken here, in the capture phase, the key never reaches the list's own keydown as well.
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
   * The pick's own blink, inside the fold, is not the fold.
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

  /** An answer chosen in the list: Edit and the note open their forms, which answer only when they are sent. */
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
  // An answer given here also waits for its fold, so the line doesn't cut the blink short.
  const settled = !waiting && (mine === undefined || mine.folded);

  return (
    // Answered, the edge goes from the risk's colour to the line's (data-answered): the risk colour asks for attention.
    <Card
      className={`approval risk-${block.risk}`}
      data-answered={settled ? '' : undefined}
      role="region"
      aria-label={`Approve ${block.tool}`}
    >
      <p className="approval-what" id={whatId}>
        <span className="tool-name">{block.tool}</span> {block.label}
      </p>
      <Text as="p" type="supporting">
        {riskLine(block, folder && folderName(folder))}
        {block.reason && <>. Quail asks because it {block.reason}</>}
      </Text>
      {block.preview && <pre className="approval-preview">{block.preview}</pre>}
      {settled ? (
        <AnsweredLine answer={block.answer ?? ''} />
      ) : (
        <div
          ref={watchFold}
          className="approval-fold"
          data-folding={mine ? (open ? 'form' : 'list') : undefined}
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
              <AnswerList buttons={approvalButtons(block)} given={mine?.answer} labelledBy={whatId} onChoose={choose} />
            )}
            {!open && autoFocus && <p className="approval-keys">{keysHint(platform())}</p>}
          </div>
        </div>
      )}
    </Card>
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

/**
 * The answers, numbered as the terminal numbers them, with the bar on one: the first, to begin with. The list is one
 * stop for Tab, the answer the bar is on. The bar follows the pointer, and the focus once the owner has put it in the
 * list (Tab, or a click); the arrows and the pointer move the focus only from inside the list, never into it, since
 * Enter or Space on an answer answers with it. Once an answer is `given`, the bar sits on it and the list takes no
 * more presses.
 */
function AnswerList({
  buttons,
  given,
  labelledBy,
  onChoose,
}: {
  buttons: ApprovalButton[];
  given: ButtonAnswer | undefined;
  labelledBy: string;
  onChoose: (answer: ButtonAnswer) => void;
}): ReactNode {
  const [bar, setBar] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const items = useRef<(HTMLLIElement | null)[]>([]);
  const picked = given === undefined ? -1 : buttons.findIndex((b) => b.answer === given);
  const at = picked === -1 ? Math.min(bar, buttons.length - 1) : picked;

  /** Puts the bar on answer `i`, and the focus with it when the owner already has the focus in the list. */
  function moveTo(i: number) {
    setBar(i);
    if (list.current?.contains(document.activeElement)) items.current[i]?.focus();
  }

  /** A key pressed on answer `i`, which has the focus. */
  function onKey(e: ReactKeyboardEvent<HTMLLIElement>, i: number) {
    // Cmd/Ctrl+Enter and Escape are the window's keys (approvalKey): one it took, or one with a modifier, is not the
    // list's as well.
    if (given !== undefined || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const next = listKey(e.key, i, buttons.length);
    if (next === undefined) return;
    e.preventDefault();
    if (next === 'answer') onChoose(buttons[i].answer);
    else moveTo(next);
  }

  return (
    // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: a listbox, numbered as the terminal's answers are.
    <ol ref={list} className="approval-answers" role="listbox" aria-labelledby={labelledBy}>
      {buttons.map((b, i) => (
        <li
          key={b.answer}
          ref={(item) => {
            items.current[i] = item;
          }}
          // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: an answer in that listbox.
          role="option"
          aria-selected={i === at}
          tabIndex={i === at ? 0 : -1}
          data-given={i === picked ? '' : undefined}
          onClick={() => given === undefined && onChoose(b.answer)}
          onKeyDown={(e) => onKey(e, i)}
          onFocus={() => given === undefined && setBar(i)}
          onMouseMove={() => given === undefined && i !== at && moveTo(i)}
        >
          <span className="approval-number">{i + 1}.</span>
          <span>
            {b.parts ? (
              <>
                {b.parts[0]}
                <i>{b.parts[1]}</i>
                {b.parts[2]}
              </>
            ) : (
              b.label
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}
