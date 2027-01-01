import { Button } from '@astryxdesign/core/Button';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { TextArea } from '@astryxdesign/core/TextArea';
import {
  Fragment,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { splitArgs } from '../../../src/interaction/approvalargs';
import type { Block } from '../../../src/interaction/blocks';
import { unseenNote } from '../../../src/interaction/calllabel';
import { diffLineKind } from '../../../src/interaction/changepreview';
import type { Picks } from '../../../src/interaction/question';
import {
  type ApprovalAction,
  type ApprovalActions,
  type ApprovalPreview,
  allowHeld,
  allowKeyName,
  answeredMark,
  answeredText,
  approvalActions,
  approvalKey,
  approvalPreview,
  approvalQuestion,
  askedBy,
  type ButtonAnswer,
  cardDrawnAt,
  dockedApprovals,
  hasMoreBelow,
  holdAllow,
  isAllowKey,
  keptWith,
  NOTHING_TICKED,
  onceDrawn,
  pressedInSight,
  type QuestionButton,
  questionBoxes,
  questionButtons,
  reasonSentence,
  shownFile,
  type Ticks,
  watchDrawn,
} from '../approval';
import { type Arrivals, nextArrivals } from '../arrive';
import { desktopBridge } from '../desktop';
import { messageBox, useCaretAtEnd, useFocusAfter } from '../focus';
import { NavArrowDown } from '../icons';
import { InOrder, tooltipInOrder } from '../inorder';
import { Markdown } from '../markdown';
import { noteAnswer } from '../questionfocus';
import { folderName } from './page';
import { TickActions } from './TickActions';

type Approval = Extract<Block, { kind: 'approval' }>;

/**
 * An approval answer as decision.answer takes it; `pick` chooses a question's option by its number, 1 first, and
 * `picks` every option ticked on one that takes several.
 */
export type Answer =
  | 'yes'
  | 'always'
  | 'project'
  | 'no'
  | { feedback: string }
  | { edit: Record<string, unknown> }
  | { pick: number }
  | { picks: Picks };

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

/**
 * Keeps a press for the card, whether or not it answers. Cmd/Ctrl+Enter must not go on from a card that refuses it: the
 * message box would send the draft in it, and the app's menu, whose Allow Once is the same key, would allow the oldest
 * call that waits.
 */
function keepPress(e: Pick<Event, 'preventDefault' | 'stopPropagation'>): void {
  e.preventDefault();
  e.stopPropagation();
}

/** Whether the owner asked for reduced motion: then there is no fold to wait for. */
const holdsStill = (): boolean =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Told while a card has sent an answer and not yet drawn its answered line, so the dock keeps it until then. */
export type KeepCard = (decisionId: string, keep: boolean) => void;

/**
 * An approval the agent waits on, in a faint box: the question, what would run (or the diff, or the plan), why quail
 * asks, and a row of buttons holding exactly the answers the engine offered, the rarer ones under More.
 * Enter never allows from outside the card; Cmd/Ctrl+Enter allows once and Escape declines, for the newest waiting
 * card (`autoFocus`, which owns those window-wide keys, names them on its buttons, and never moves the focus). Only a
 * form the owner opens (Edit, the note, a question's own answer) takes the focus, into its box, and Back gives it to
 * the button that opened the form. Answered while it holds the focus, the card hands it to the message box. A card
 * sends one answer: its buttons fold away, and the answered line shows once the engine's frame says
 * how the decision was answered, never before. Answered in another tab or on the Mac, the buttons give way to the
 * answer at once.
 *
 * A question from ask_user (a block that carries one) is the same card with other answers: the question as its
 * heading, a button for each option, "Something else" for the owner's own words and "Skip". Nothing meant for an
 * approval may answer it, so the window's keys do nothing for it and its buttons name none; it sends, folds and
 * settles exactly as an approval does. One that takes several options has boxes to tick instead (TickActions).
 */
export function ApprovalCard({
  block,
  onAnswer,
  autoFocus,
  folder,
  auto = false,
  onKeep,
  rises,
}: {
  block: Approval;
  onAnswer: SendAnswer;
  autoFocus: boolean;
  /** The conversation's working folder, which the question names when a command runs there. */
  folder?: string;
  /** Whether auto mode is on, which the reason then names. */
  auto?: boolean;
  /** The dock's: told while this card's answer, sent from here, has yet to show (see KeepCard). */
  onKeep?: KeepCard;
  /** The dock's: the card arrived live, so it rises into place there as a card does in the transcript. */
  rises?: boolean;
}): ReactNode {
  const [open, setOpen] = useState<'edit' | 'feedback'>();
  const [text, setText] = useState('');
  /** What is ticked, and for which decision: a tick is only a number, another option's in another question. */
  const [ticked, setTicked] = useState<{ decisionId: string; ticks: Ticks }>();
  const [given, setGiven] = useState<Given>();
  /**
   * The decision this card has sent an answer for. A ref, set before React draws anything, so a second press in the
   * same moment (a double click, Run then Don't run, a menu item then Ctrl+Enter) finds it and sends nothing.
   */
  const sentFor = useRef<string>(undefined);
  const { decisionId, question } = block;
  const waiting = block.answer === undefined;
  const mine = given?.decisionId === decisionId ? given : undefined;
  const boxes = questionBoxes(block);
  const ticks = ticked?.decisionId === decisionId ? ticked.ticks : NOTHING_TICKED;
  const card = useRef<HTMLElement>(null);
  // Only for an answer given here: one given on another device must not send what is being typed to the message box.
  useFocusAfter(card, () => (sentFor.current === decisionId ? messageBox() : null), mine !== undefined);

  const send = useCallback(
    (answer: Answer) => {
      if (sentFor.current === decisionId) return;
      sentFor.current = decisionId;
      noteAnswer();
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

  useEffect(() => (waiting ? watchDrawn(decisionId) : undefined), [waiting, decisionId]);

  // When this card was first drawn as the one the window's keys answer, for this decision. Until then every key came
  // too early.
  const ownsKeysAt = useRef(Number.POSITIVE_INFINITY);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another decision in the same card starts the wait again.
  useEffect(() => {
    if (!autoFocus || !waiting) return;
    const stop = onceDrawn((at) => {
      ownsKeysAt.current = at;
    });
    return () => {
      stop();
      ownsKeysAt.current = Number.POSITIVE_INFINITY;
    };
  }, [autoFocus, waiting, decisionId]);

  useEffect(() => {
    if (!autoFocus || !waiting) return;
    const onKey = (e: KeyboardEvent) => {
      // Sent from here, the card has nothing more to say until the engine's frame comes.
      if (sentFor.current === decisionId) {
        if (isAllowKey(e)) keepPress(e);
        return;
      }
      const answer = approvalKey(e, block, open);
      // Another card's open form holds Allow Once back (holdAllow), and keeps the key.
      if (!answer || (answer === 'yes' && allowHeld())) return;
      if (!pressedInSight(e, ownsKeysAt.current)) {
        if (answer === 'yes') keepPress(e);
        return;
      }
      // Taken here, in the capture phase, the key never reaches a focused button's own keydown as well.
      keepPress(e);
      send(answer);
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, [autoFocus, waiting, open, block, decisionId, send]);

  // With a form open, or the words of a question's "Something else", Cmd/Ctrl+Enter is taken whether or not this card
  // owns the window's keys, and until the engine answers: the app's menu would otherwise run the command as asked.
  const holding = waiting && (open !== undefined || ticks.somethingElse);
  useEffect(() => {
    if (!holding) return;
    const release = holdAllow();
    const take = (e: KeyboardEvent) => {
      if (isAllowKey(e)) keepPress(e);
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
  const foldBox = useRef<HTMLDivElement>(null);
  const watchFold = useCallback((fold: HTMLDivElement | null) => {
    foldBox.current = fold;
    if (!fold) return;
    const done = (e: Event) => {
      if (e.target === fold) setGiven((g) => g && { ...g, folded: true });
    };
    for (const type of ['animationend', 'animationcancel']) fold.addEventListener(type, done);
    return () => {
      foldBox.current = null;
      for (const type of ['animationend', 'animationcancel']) fold.removeEventListener(type, done);
    };
  }, []);

  /**
   * An answer chosen on a button or in a menu: Edit and the note (a question's "Something else") open their forms,
   * which answer only when sent.
   */
  function choose(answer: ButtonAnswer | { pick: number }) {
    if (sentFor.current === decisionId) return;
    if (answer === 'edit' || answer === 'feedback') {
      setOpen(answer);
      setText(answer === 'edit' ? (block.command ?? '') : '');
      return;
    }
    send(answer);
  }

  /** Changes what is ticked, until it is sent: what comes back after a lost send is what was sent. */
  function tick(next: Ticks) {
    if (sentFor.current !== decisionId) setTicked({ decisionId, ticks: next });
  }

  function sendText() {
    if (!text.trim()) return;
    // A command goes as it stands in the box: a space at either end can be part of a file's name.
    send(open === 'edit' ? { edit: { command: text } } : { feedback: text.trim() });
  }

  // Only the engine's answer settles the card: until its frame says so, a slow or offline link may never deliver ours.
  // An answer given here also waits for its fold, so the line doesn't cut it short.
  const settled = !waiting && (mine === undefined || mine.folded);
  // A question has nothing to preview: its options are its buttons.
  const preview = question ? undefined : approvalPreview(block);
  // A plan has no scroll of its own in the dock, and reads as going on where the buttons cut it.
  const below = useMoreBelow(foldBox, !settled && preview !== undefined && preview.kind !== 'plan');
  const form = formWords(open, question !== undefined);
  const unseenId = useId();
  const headingId = useId();
  const unseen = open === 'edit' ? unseenNote(text, block.command) : undefined;

  // In the dock, a card answered here stays until its answered line is due, then goes to the transcript. Told before
  // the paint, so the line is never drawn in the dock for a frame first.
  const keeping = mine !== undefined && !settled;
  useLayoutEffect(() => {
    if (!keeping || !onKeep) return;
    onKeep(decisionId, true);
    return () => onKeep(decisionId, false);
  }, [keeping, decisionId, onKeep]);

  return (
    // A named section is a region, which a screen reader lists among the page's landmarks.
    <section
      ref={card}
      className={`approval${question ? ' question' : ''} risk-${block.risk}${rises ? ' rise-card' : ''}`}
      data-answered={settled ? '' : undefined}
      aria-label={question ? 'Question from Quail' : `Approve ${block.tool}`}
    >
      {/* It names the group of boxes, so only a card with boxes needs an id on it. */}
      <p id={boxes && headingId} className="approval-question">
        {question ? question.text : <InOrder text={approvalQuestion(block, folder && folderName(folder))} />}
      </p>
      {block.agent && <p className="approval-agent">{askedBy(block)}</p>}
      {preview && <Preview {...preview} box={below.box} />}
      {/* Answered, it says nothing of auto mode: the block doesn't keep whether it was on when quail asked. */}
      {block.reason && (
        <p className="approval-reason">
          <InOrder text={reasonSentence(block.reason, auto && !settled)} />
        </p>
      )}
      {settled ? (
        <AnsweredLine block={block} />
      ) : (
        <div
          ref={watchFold}
          className="approval-fold"
          data-folding={mine ? (open ? 'form' : 'actions') : undefined}
          inert={mine !== undefined}
          // The second click of a double click on the card before must not answer this one, which nobody has read.
          onClickCapture={(e) => {
            if (!pressedInSight(e, cardDrawnAt(decisionId))) keepPress(e);
          }}
        >
          <div className="approval-ask">
            {boxes ? (
              <TickActions boxes={boxes} ticks={ticks} labelledBy={headingId} onTick={tick} onAnswer={send} />
            ) : open ? (
              <AnswerForm opener={() => card.current?.querySelector(`[data-opens="${open}"]`)} onSend={sendText}>
                <TextArea
                  label={form.label}
                  isLabelHidden
                  // The owner pressed a button to type here, so the box takes the focus: this is their move, not the
                  // card's, which takes none as it arrives. Without it the focus fell to the page when the pressed
                  // button went, and a keyboard had to Tab back from the top.
                  hasAutoFocus
                  // A command stands in the order it runs, whatever its first letter; a note reads as its words do.
                  dir={open === 'edit' ? 'ltr' : undefined}
                  value={text}
                  rows={open === 'edit' ? 2 : 1}
                  onChange={setText}
                  placeholder={form.placeholder}
                  aria-describedby={unseen && unseenId}
                />
                {unseen && (
                  <p id={unseenId} className="approval-unseen" role="status">
                    {unseen}
                  </p>
                )}
                <div className="approval-choices">
                  <Button variant="ghost" label="Back" onClick={() => setOpen(undefined)} />
                  <Button type="submit" variant={form.variant} label={form.send} isDisabled={!text.trim()} />
                </div>
              </AnswerForm>
            ) : question ? (
              <QuestionActions buttons={questionButtons(block)} onChoose={choose} />
            ) : (
              <Actions actions={approvalActions(block)} ownsKeys={autoFocus} moreBelow={below.more} onChoose={choose} />
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * What would run or change, waiting or answered: a plan as an answer's Markdown is drawn, a change with its added and
 * removed lines in the Changes pane's colours (each keeps its sign, so colour is not the only cue), a call's arguments
 * each as a block of its own, anything else as it is.
 */
export function Preview({
  kind,
  text,
  shown,
  box,
}: ApprovalPreview & { box?: Ref<HTMLDivElement & HTMLPreElement> }): ReactNode {
  if (kind === 'shown' && shown) return <ShownPreview shown={shown} box={box} />;
  if (kind === 'plan')
    return (
      <div className="approval-preview approval-plan">
        <Markdown text={text} plan />
      </div>
    );
  if (kind === 'args')
    return (
      <div className="approval-preview approval-args" ref={box}>
        {splitArgs(text).map((arg, i) => (
          // By place: a request's arguments never change or move.
          <p key={i}>
            <InOrder text={arg} />
          </p>
        ))}
      </div>
    );
  return (
    <pre className="approval-preview" ref={box}>
      {kind === 'diff' ? diffLines(text) : <InOrder text={text} />}
    </pre>
  );
}

/** Opens the folder of a card's file with the file marked. In the Quail app alone: a browser can't reach the Mac's files. */
export function ShowInFinder({ path }: { path: string }): ReactNode {
  const app = desktopBridge();
  if (!app) return null;
  return (
    <>
      {' '}
      <Button
        variant="ghost"
        size="sm"
        label="Show in Finder"
        tooltip={tooltipInOrder(path)}
        onClick={() => app.reveal(path)}
      />
    </>
  );
}

/**
 * What an act for the owner would do: its rows as a list of terms, the files that go along, then its whole text and how
 * each text file begins, as they are written. Nothing is cut or folded away: a yes is a yes to all of it.
 */
function ShownPreview({
  shown,
  box,
}: {
  shown: NonNullable<ApprovalPreview['shown']>;
  box?: Ref<HTMLDivElement & HTMLPreElement>;
}): ReactNode {
  const files = shown.files ?? [];
  return (
    <div className="approval-preview approval-shown" ref={box}>
      <dl className="approval-shown-rows">
        {shown.rows.map(({ label, value }, i) => (
          // By place: a card's rows never change or move.
          <Fragment key={i}>
            <dt>
              <InOrder text={label} />
            </dt>
            <dd>
              <InOrder text={value} />
            </dd>
          </Fragment>
        ))}
        {files.map((file, i) => (
          <Fragment key={`file-${i}`}>
            <dt>File</dt>
            <dd>
              <InOrder text={shownFile(file)} />
              <ShowInFinder path={file.path} />
            </dd>
          </Fragment>
        ))}
      </dl>
      {shown.body !== undefined && (
        <pre className="approval-shown-body">
          <InOrder text={shown.body} />
        </pre>
      )}
      {files.map((file, i) =>
        file.start === undefined ? null : (
          <Fragment key={`start-${i}`}>
            <p className="approval-shown-start">
              The file <InOrder text={file.name} /> begins:
            </p>
            <pre className="approval-shown-body">
              <InOrder text={file.start} />
            </pre>
          </Fragment>
        ),
      )}
    </div>
  );
}

/**
 * Whether a card's preview goes on below what is in view (hasMoreBelow), over the fold with its buttons, and the ref
 * for the preview's box. Looked at again as anything scrolls or either box changes size.
 */
function useMoreBelow(fold: RefObject<HTMLDivElement | null>, shown: boolean) {
  const box = useRef<HTMLDivElement & HTMLPreElement>(null);
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const preview = box.current;
    const buttons = fold.current;
    if (!shown || !preview || !buttons) return;
    const look = () =>
      setMore(hasMoreBelow(preview, preview.getBoundingClientRect().bottom - buttons.getBoundingClientRect().top));
    look();
    addEventListener('scroll', look, { capture: true, passive: true });
    const sizes = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(look);
    sizes?.observe(preview);
    sizes?.observe(buttons);
    return () => {
      removeEventListener('scroll', look, { capture: true });
      sizes?.disconnect();
    };
  }, [fold, shown]);
  return { box, more };
}

/** A diff's lines, the changed ones each in a span of its kind; read together they are the text as it came. */
function diffLines(text: string): ReactNode[] {
  return text.split('\n').map((line, i) => {
    const kind = diffLineKind(line);
    const shown = <InOrder text={line} />;
    return (
      <Fragment key={i}>
        {i > 0 && '\n'}
        {kind ? <span className={`diff-${kind}`}>{shown}</span> : shown}
      </Fragment>
    );
  });
}

/** The form an answer opened in place of the card's buttons. When it closes holding the focus, `opener` takes it. */
function AnswerForm({
  opener,
  onSend,
  children,
}: {
  /** Finds the button that opened the form, which is drawn again as the form goes. */
  opener: () => HTMLElement | null | undefined;
  onSend: () => void;
  children: ReactNode;
}): ReactNode {
  const form = useRef<HTMLFormElement>(null);
  useFocusAfter(form, opener);
  /** Whether a key has been pressed in the form, rather than held since before it opened. */
  const pressed = useRef(false);
  useCaretAtEnd(form);
  return (
    <form
      ref={form}
      className="approval-note"
      onSubmit={(e) => {
        e.preventDefault();
        onSend();
      }}
      // Escape in the box is the box's. Docked, the card sits in the composer's column, where Escape leaves a message
      // edit (revise.ts), which the owner, writing here, does not mean to.
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation();
        // The Enter that opened the form, held, would add empty lines to the command.
        pressed.current ||= !e.repeat;
        if (e.key === 'Enter' && !pressed.current) e.preventDefault();
      }}
    >
      {children}
    </form>
  );
}

/** The form a button opens, as the attribute AnswerForm's `opener` finds it by; none for one that answers at once. */
const opens = (answer: ButtonAnswer | { pick: number }) =>
  answer === 'edit' || answer === 'feedback' ? { 'data-opens': answer } : {};

/** What a card's form says: its field's name and placeholder, and its send button's words and look. */
interface FormWords {
  label: string;
  placeholder: string;
  send: string;
  variant: 'primary' | 'destructive';
}

/**
 * The words of the form a card has open: the command to edit, the note an approval is declined with, or the owner's
 * own answer to a question. That last one is an answer, not a refusal, so its button is not the destructive one.
 */
function formWords(open: 'edit' | 'feedback' | undefined, question: boolean): FormWords {
  if (open === 'edit')
    return { label: 'The command to run', placeholder: '', send: 'Run the edited command', variant: 'primary' };
  if (question)
    return { label: 'Your answer', placeholder: 'Type your answer', send: 'Send answer', variant: 'primary' };
  return {
    label: 'What Quail should do instead',
    placeholder: 'Tell Quail what to do instead',
    send: 'Decline with this note',
    variant: 'destructive',
  };
}

/**
 * A question's answers: its options one under another, in the model's order, the first filled since it is the
 * model's recommendation; then a row with "Something else" and "Skip". An option is named by its whole text and
 * wraps over the lines it needs (app.css), since the text is the choice. No button names a key: none answers a
 * question (approvalKey).
 */
function QuestionActions({
  buttons,
  onChoose,
}: {
  buttons: QuestionButton[];
  onChoose: (answer: QuestionButton['answer']) => void;
}): ReactNode {
  const options = buttons.filter((b) => typeof b.answer === 'object');
  const others = buttons.filter((b) => typeof b.answer !== 'object');
  return (
    <>
      {options.length > 0 && (
        <div className="question-options">
          {options.map((option, i) => (
            <Button
              key={option.label}
              className="question-option"
              variant={i === 0 ? 'primary' : 'secondary'}
              label={option.label}
              onClick={() => onChoose(option.answer)}
            />
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="approval-actions">
          {others.map((other) => (
            <Button
              key={other.label}
              variant={other.answer === 'no' ? 'ghost' : 'secondary'}
              label={other.label}
              {...opens(other.answer)}
              onClick={() => onChoose(other.answer)}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** The keys the card that owns the window's keys answers to, as aria-keyshortcuts names them, by answer. */
const SHORTCUTS: Partial<Record<ButtonAnswer, string>> = { yes: 'Control+Enter Meta+Enter', no: 'Escape' };

/** The hint each of those keys shows inside its button, as the keyboard prints it. */
const keyHint = (answer: ButtonAnswer): string | undefined =>
  answer === 'yes' ? allowKeyName(platform()) : answer === 'no' ? 'Esc' : undefined;

/**
 * The card's answers: a row of buttons, Allow once first and filled, then More with the rarer answers in the
 * terminal's words (none when there are none). The row wraps on a narrow screen. On the card that owns the window's
 * keys, Allow once and No name theirs in a quiet hint, which a screen reader skips (`aria-keyshortcuts` says it) and a
 * touch screen hides (the stylesheet's `pointer: coarse`): a phone's keyboard has no ⌘ or Esc.
 *
 * After the buttons, which the dock holds in view, a line says that the preview goes on below what is in view: a Mac
 * shows no scroll bar until something scrolls. A screen reader skips it, since it reads the whole preview either way.
 *
 * Under the row, a line says what Always allow (or the project's rule, in the row) grants, in the tooltip's words.
 * Only a touch screen shows it (the stylesheet's `pointer: coarse`): there a tap acts at once, and
 * Astryx opens no tooltip on a tap that acts, so the grant would otherwise go unread. A screen reader skips it, having
 * the same words as the button's description.
 */
function Actions({
  actions,
  ownsKeys,
  moreBelow,
  onChoose,
}: {
  actions: ApprovalActions;
  ownsKeys: boolean;
  moreBelow: boolean;
  onChoose: (answer: ButtonAnswer) => void;
}): ReactNode {
  const grant = actions.buttons.find((b) => b.answer === 'always' || b.answer === 'project');
  return (
    <>
      <div className="approval-actions">
        {actions.buttons.map((action) => (
          <ActionButton key={action.answer} action={action} ownsKeys={ownsKeys} onChoose={onChoose} />
        ))}
        {actions.more.length > 0 && (
          <DropdownMenu
            placement="below"
            alignment="end"
            items={actions.more.map((item) => ({
              id: item.answer,
              label: tooltipInOrder(item.label),
              onClick: () => onChoose(item.answer),
            }))}
            renderTrigger={(trigger) => (
              <Button
                variant="ghost"
                label="More answers"
                endContent={<Icon icon={NavArrowDown} />}
                // The note opens from the menu, which has closed by the time the form does.
                {...opens('feedback')}
                {...trigger}
              >
                More
              </Button>
            )}
          />
        )}
        {moreBelow && (
          <p className="approval-below" aria-hidden="true">
            Scroll to see the rest
          </p>
        )}
      </div>
      {grant?.wording && (
        <p className="approval-grant" aria-hidden="true">
          <InOrder text={`${grant.label}: ${grant.wording}`} />
        </p>
      )}
    </>
  );
}

/** One answer's button: its short name, with the terminal's wording as its tooltip and accessible description. */
function ActionButton({
  action,
  ownsKeys,
  onChoose,
}: {
  action: ApprovalAction;
  ownsKeys: boolean;
  onChoose: (answer: ButtonAnswer) => void;
}): ReactNode {
  const hint = ownsKeys ? keyHint(action.answer) : undefined;
  return (
    <Button
      variant={action.answer === 'yes' ? 'primary' : 'secondary'}
      label={action.label}
      tooltip={action.wording && tooltipInOrder(action.wording)}
      aria-keyshortcuts={hint ? SHORTCUTS[action.answer] : undefined}
      {...opens(action.answer)}
      endContent={
        hint && (
          <span className="approval-key" aria-hidden="true">
            {hint}
          </span>
        )
      }
      onClick={() => onChoose(action.answer)}
    />
  );
}

/** What the dock holds (dockedApprovals), the ids the transcript leaves out for it, and how a card asks to stay. */
export interface ApprovalDockState {
  approvals: Approval[];
  ids: ReadonlySet<string>;
  keep: KeepCard;
}

/**
 * The approvals docked on the composer, from the conversation's blocks: every one waiting, and one answered from the
 * dock until its fold is over (KeepCard). The conversation hands `approvals` to ApprovalDock and `ids` to the
 * transcript, which leaves those out.
 */
export function useApprovalDock(blocks: readonly Block[]): ApprovalDockState {
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  const keep = useCallback<KeepCard>((decisionId, on) => setKept((k) => keptWith(k, decisionId, on)), []);
  const approvals = dockedApprovals(blocks, kept);
  return { approvals, ids: new Set(approvals.map((b) => b.id)), keep };
}

/**
 * The pending approvals, docked on top of the composer and joined to it, so one stays in view until it is answered.
 * Several stand in the transcript's order, the newest last, nearest the composer: it owns the window's keys, as the
 * newest card always has, and its buttons name them. The stack takes at most half the window and scrolls itself past
 * that, so when a new one arrives the stack shows it from its top, its buttons held on the stack's bottom edge
 * (app.css). The keys stay the newest's while the owner scrolls an older one into view: the hints say whose they are.
 *
 * A card that arrives while the page watches the conversation live (`session`, `caughtUp`: see nextArrivals) rises
 * into place as a card does in the transcript. Answered, it moves to the transcript, which knows it came from here and
 * does not raise it again. Marked `data-own-scroll`, so a wheel the stack takes is not the reader leaving the end of
 * the transcript (follow.ts). Nothing when none waits.
 */
export function ApprovalDock({
  approvals,
  onAnswer,
  onKeep,
  folder,
  auto,
  session,
  caughtUp,
}: {
  approvals: readonly Approval[];
  onAnswer: SendAnswer;
  onKeep: KeepCard;
  folder?: string;
  /** Whether auto mode is on, which a card's reason names: required, since left out it would read as off. */
  auto: boolean;
  session: string;
  caughtUp: boolean;
}): ReactNode {
  const owner = approvals.findLast((b) => b.answer === undefined)?.id;
  const newest = approvals.at(-1)?.id;
  const stack = useRef<HTMLDivElement>(null);
  const arrived = useDockArrivals(session, caughtUp, approvals);
  useLayoutEffect(() => {
    if (newest !== undefined && stack.current) showNewest(stack.current);
  }, [newest]);
  if (approvals.length === 0) return null;
  return (
    <div className="approval-dock" ref={stack} data-own-scroll="">
      {approvals.map((block) => (
        <ApprovalCard
          key={block.id}
          block={block}
          onAnswer={onAnswer}
          autoFocus={block.id === owner}
          folder={folder}
          auto={auto}
          onKeep={onKeep}
          rises={arrived.has(block.id)}
        />
      ))}
    </div>
  );
}

/**
 * The docked cards that arrived live, kept between renders as the transcript keeps its own (nextArrivals). Updating
 * the ref in render is safe: the same approvals give the same Arrivals, so a render that runs twice changes nothing.
 */
function useDockArrivals(session: string, caughtUp: boolean, approvals: readonly Approval[]): Arrivals['arrived'] {
  const seen = useRef<Arrivals | undefined>(undefined);
  seen.current = nextArrivals(seen.current, { session, caughtUp, ids: approvals.map((b) => b.id) }, Date.now());
  return seen.current.arrived;
}

/**
 * Scrolls the dock's stack to its newest card's top, or as far as it goes. Its own scroll only: scrollIntoView would
 * move the transcript too, under the follower (follow.ts). The stack is positioned, so a card's offsetTop is from it.
 */
function showNewest(stack: HTMLElement): void {
  const card = stack.lastElementChild;
  if (card instanceof HTMLElement) stack.scrollTop = card.offsetTop;
}

/**
 * How the approval or the question was answered, after its mark (✓ or ✗), which a screen reader skips: the words
 * say it.
 */
function AnsweredLine({ block }: { block: Approval }): ReactNode {
  const mark = answeredMark(block);
  return (
    <p className="approval-answer">
      {mark && <span aria-hidden="true">{`${mark} `}</span>}
      {answeredText(block)}
    </p>
  );
}
