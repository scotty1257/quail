import { Box, type Key, Text } from 'ink';
import { useMemo, useRef, useState } from 'react';
import { rerunQuestion } from '../agent/rerun';
import type { ApprovalAnswer, ApprovalRequest } from '../agent/session';
import { type ApprovalChoice, approvalChoices, keepsRunning } from '../interaction/approvals';
import { unseenNote } from '../interaction/calllabel';
import { ASK_EXPERT } from '../tools/expert';
import { inOneLine } from '../util/text';
import {
  type ApprovalWords,
  approvalFit,
  isAnswerCut,
  PREVIEW_PADDING,
  previewKind,
  previewRows,
  scrollLine,
  shownChoices,
} from './approvalbox';
import { TextInput } from './input';
import { useAnswerKeys, useKeyInput, useShownFor } from './keyinput';
import { riskColor, theme, toolVerb } from './theme';
import { canAnswerApproval } from './typeahead';
import { PANEL_EDGE, textRows } from './viewport';

const titles: Record<string, string> = {
  edit_file: 'Edit file',
  write_file: 'Write file',
  run_command: 'Run command',
  screen: 'Use an app',
  browser: 'Use the browser',
  web_search: 'Search the web',
  fetch_url: 'Fetch URL',
  ask_expert: 'Ask the expert?',
  exit_plan: 'Ready to implement?',
};

/** What the box holds for one request. */
interface BoxState {
  req: ApprovalRequest;
  /** A new object each time the list of answers appears, for useShownFor. */
  list: object;
  /** The selected answer. */
  sel: number;
  /** The first preview row shown. */
  offset: number;
  /** The text box open in place of the list: what to do instead, or the command to change before it runs. */
  typing?: 'feedback' | 'edit';
  /** The command as it stands in that box, once it has been changed. */
  edited?: string;
}

const opened = (req: ApprovalRequest): BoxState => ({ req, list: {}, sel: 0, offset: 0 });

/**
 * The box that asks before a tool call runs: what would run, why quail asks, and the answers. What fits on the screen
 * is worked out in approvalbox.ts: a long command or change scrolls (PgUp/PgDn, or shift with the arrows) and the
 * question, the reason and the answers stay.
 */
export function Approval({
  req,
  onAnswer,
  autoAvailable,
  auto,
  width = 80,
  maxRows = Number.POSITIVE_INFINITY,
  rowsUnder = 1,
}: {
  req: ApprovalRequest;
  onAnswer: (a: ApprovalAnswer) => void;
  autoAvailable: boolean;
  /** Whether auto mode is on: only then does the reason say that quail asks in spite of it. */
  auto: boolean;
  /** The columns the box has, its bar and padding included. */
  width?: number;
  /** The rows it may take. */
  maxRows?: number;
  /** The blank rows under it: none in a window too short for the prompt, where the status bar has its own. */
  rowsUnder?: number;
}) {
  // In a ref, as in the question box: keys that arrive in one read (↓ ↓ enter) are handled before the box is drawn
  // again, and Enter must answer with the row the arrows moved to, not with the "yes" the last frame had selected. Kept
  // with its request, so another one in the same box starts on its first answer.
  const box = useRef<BoxState>(opened(req));
  if (box.current.req !== req) box.current = opened(req);
  const [, redraw] = useState(0);
  const show = (next: Partial<BoxState>) => {
    box.current = { ...box.current, ...next };
    redraw((n) => n + 1);
  };
  const { list, sel, offset, typing, edited } = box.current;
  // Keys typed ahead of the list must not answer it.
  const shownFor = useShownFor(list);
  useAnswerKeys(!!typing);
  const verb = toolVerb[req.tool.name] ?? req.tool.name;
  const isPlan = req.tool.name === 'exit_plan';
  const blocked = req.sandboxBlocked;
  const asked = blocked ? undefined : question(req);
  const why = useMemo(() => reasons(req, auto), [req, auto]);
  // The answers offered here are the same ones the Mac helper offers (src/interaction/approvals.ts).
  const choices = useMemo(() => approvalChoices(req), [req]);
  const options = useMemo(
    () => shownChoices(choices, { reasons: why, question: asked }, { width, maxRows }),
    [choices, why, asked, width, maxRows],
  );
  // The e key opens the editor only when the list offers it, so the rule lives in one place.
  const canEdit = options.some((o) => o.answer === 'edit');

  const choose = (k: number) => {
    const a = options[k].answer;
    if (a === 'feedback' || a === 'edit') show({ typing: a });
    else onAnswer(a);
  };

  /**
   * An answer's number. It answers for what has been read: an answer that is cut to one line opens out once it is
   * selected, and then its number, or Enter, takes it, as a new press after the usual moment to read it.
   */
  const press = (k: number, selected: number) => {
    if (k !== selected && isCut(k)) select(k);
    else choose(k);
  };
  /** Whether an answer is cut: for good by shownChoices, or only until it is selected. */
  const isCut = (k: number) =>
    options[k].label !== inOneLine(choices[k].label) || (fit.folded && isAnswerCut(words.options[k], width));
  /** Moves to an answer. One that was cut gets its moment to be read, as if the list had just appeared. */
  const select = (k: number) => show(isCut(k) ? { sel: k, list: {} } : { sel: k });

  const command = String(req.args.command);
  // Wrapped once per request: the box is drawn again with every frame of the busy animation.
  const preview = useMemo(() => previewRows(req, width), [req, width]);
  const kind = previewKind(req);
  const unseen = typing === 'edit' ? unseenNote(edited ?? command, command) : undefined;
  // What an act for the owner would do names itself: "Add an event: Dentist".
  const heading = req.shown ? inOneLine(req.shown.title) : (titles[req.tool.name] ?? verb);
  const words: ApprovalWords = {
    title: [req.agent ? `[${req.agent} agent]` : '', heading, subject(req)].filter(Boolean).join(' '),
    ...(req.shown && { titleWhole: true }),
    preview,
    reasons: why,
    question: asked,
    options: options.map((o, k) => `❯ ${k + 1}. ${o.label}`),
    hint: autoAvailable && !req.reason && !isPlan ? 'shift+tab to turn on auto mode' : undefined,
    typing: typing && {
      hint: typingHint(typing, req),
      // Two boxes' edges, the prompt sign and its space, and a last column for the cursor.
      lines: typing === 'edit' ? textRows([`${edited ?? command} `], width - PANEL_EDGE * 2 - 2) : 1,
      edits: typing === 'edit',
      note: unseen && `▲ ${unseen}`,
    },
  };
  const fit = approvalFit(words, { width, maxRows, sel });
  const gap = fit.spaced ? 1 : 0;
  const last = preview.length - fit.shown;
  // The window can grow as the cursor moves to a shorter answer, so the offset is held to it here too.
  const first = Math.min(offset, last);
  const scrollBy = (d: number) => {
    const from = Math.min(box.current.offset, last);
    show({ offset: Math.max(0, Math.min(from + d, last)) });
  };
  /** Scrolls the preview for the keys that do; false for any other key. */
  const scrolled = (key: Key): boolean => {
    if (!fit.scrolls) return false;
    // A page keeps one row of the last one, so the eye finds its place.
    const page = Math.max(1, fit.shown - 1);
    if (key.pageUp || key.pageDown) scrollBy(key.pageUp ? -page : page);
    else if (key.shift && (key.upArrow || key.downArrow)) scrollBy(key.upArrow ? -1 : 1);
    else return false;
    return true;
  };

  useKeyInput(
    (input, key) => {
      const now = box.current;
      // A text box may have opened on a key from this same read; what follows it is not for the list.
      if (now.typing) return;
      if (scrolled(key)) return;
      if (key.upArrow) return select((now.sel - 1 + options.length) % options.length);
      if (key.downArrow) return select((now.sel + 1) % options.length);
      // An answer that a key from this same read moved to isn't drawn yet, so nobody has read it.
      if (now.list !== list || !canAnswerApproval(key, shownFor())) return;
      if (key.return) choose(now.sel);
      else if (key.escape) onAnswer('no');
      else if (/^[1-9]$/.test(input) && Number(input) <= options.length) press(Number(input) - 1, now.sel);
      else if (input === 'y') onAnswer('yes');
      else if (input === 'e' && canEdit) show({ typing: 'edit' });
      else if (input === 'n') onAnswer('no');
    },
    { isActive: !typing },
  );

  useKeyInput(
    (_input, key) => {
      if (key.pageUp || key.pageDown) scrolled(key);
      if (key.escape) show({ typing: undefined, edited: undefined, list: {} });
    },
    { isActive: !!typing },
  );

  const color = riskColor[req.risk];
  const rows = preview.slice(first, first + fit.shown).join('\n');
  const more = fit.scrolls ? (
    <Text color={theme.faint}>
      {scrollLine({ first, shown: fit.shown, total: preview.length, width: width - PANEL_EDGE - PREVIEW_PADDING })}
    </Text>
  ) : null;

  return (
    <Box
      flexDirection="column"
      backgroundColor={theme.panel}
      paddingX={1}
      paddingY={gap}
      marginBottom={rowsUnder}
      borderStyle="bold"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={color}
    >
      <Text wrap={fit.folded && !words.titleWhole ? 'truncate-middle' : 'wrap'}>
        {req.agent ? <Text color={theme.think}>[{req.agent} agent] </Text> : null}
        <Text bold color={isPlan ? theme.accent : color}>
          {heading}
        </Text>
        {subject(req) ? <Text color={theme.muted}> {subject(req)}</Text> : null}
      </Text>
      {!fit.shown ? null : kind === 'args' ? (
        <Box marginY={gap} flexDirection="column">
          <Text color={theme.faint}>{rows}</Text>
          {more}
        </Box>
      ) : (
        <Box marginY={gap} flexDirection="column" backgroundColor={theme.panel2} paddingX={1}>
          <Text color={kind === 'command' ? theme.cream : undefined}>{rows}</Text>
          {more}
        </Box>
      )}
      {fit.reasons.length ? (
        <Box marginBottom={gap} flexDirection="column">
          {fit.reasons.map((reason) => (
            <Text key={reason} color={theme.warn}>
              {reason}
            </Text>
          ))}
        </Box>
      ) : null}
      {typing ? (
        <Box flexDirection="column">
          <Text color={theme.muted}>{typingHint(typing, req)}</Text>
          {typing === 'edit' ? (
            <TextInput
              active
              initialValue={command}
              prompt="$"
              width={width - PANEL_EDGE}
              maxLines={fit.lines}
              wholePastes
              onChange={(text) => show({ edited: text })}
              // Compared and sent as it stands: a space at either end can be part of a file's name.
              onSubmit={(t) => onAnswer(t === command ? 'yes' : { edit: { command: t } })}
            />
          ) : (
            <TextInput
              active
              width={width - PANEL_EDGE}
              maxLines={fit.lines}
              onSubmit={(t) => onAnswer({ feedback: t })}
              placeholder={isPlan ? 'e.g. keep the old API working too' : 'e.g. use pnpm instead'}
            />
          )}
          {words.typing?.note ? <Text color={theme.warn}>{words.typing.note}</Text> : null}
        </Box>
      ) : (
        <Box flexDirection="column">
          {words.question ? <Text color={theme.text}>{words.question}</Text> : null}
          {options.map((o, k) => (
            <Text key={k} wrap={fit.folded && k !== sel ? 'truncate-end' : 'wrap'}>
              <Text color={k === sel ? theme.accent : theme.faint}>{k === sel ? '❯ ' : '  '}</Text>
              <Text color={k === sel ? theme.cream : theme.muted}>
                {k + 1}. <ChoiceLabel choice={o} />
              </Text>
            </Text>
          ))}
          {words.hint && fit.spaced ? <Text color={theme.faint}>{words.hint}</Text> : null}
        </Box>
      )}
    </Box>
  );
}

/** The tools whose label the box shows under the title: a command, a plan, a question with the files it brings. */
const SHOWN_BELOW: ReadonlySet<string> = new Set(['run_command', 'exit_plan', ASK_EXPERT]);

/** What the title names after the tool: the file, the page or the search. */
const subject = (req: ApprovalRequest): string =>
  SHOWN_BELOW.has(req.tool.name) || req.shown ? '' : inOneLine(req.label);

/** Why the box asks, a line each. */
function reasons(req: ApprovalRequest, auto: boolean): string[] {
  const { sandboxBlocked: blocked, reason } = req;
  const lines = blocked
    ? [rerunQuestion(blocked), ...(blocked.network ? [`It will have the network: ${blocked.network}.`] : [])]
    : reason
      ? [`Needs your OK${auto ? ' even in auto mode' : ''}: ${reason}`]
      : [];
  return lines.map((line) => `▲ ${inOneLine(line)}`);
}

/** What the answers answer. It is never cut, so it is where the box says that a command goes on after the turn. */
function question(req: ApprovalRequest): string {
  if (req.tool.name === 'exit_plan') return 'Approve this plan?';
  return keepsRunning(req) ? 'Run it and keep it running in the background?' : 'Do you want to proceed?';
}

/** The line over the text box that takes the place of the answers. */
function typingHint(typing: 'feedback' | 'edit', req: ApprovalRequest): string {
  if (typing === 'edit')
    return `Edit the command, then enter to run it${keepsRunning(req) ? ' in the background' : ''} (esc to go back)`;
  return `${req.tool.name === 'exit_plan' ? 'What should change in the plan?' : 'What should quail do instead?'} (esc to go back)`;
}

/** An answer's words, with the command it names in italic, as the web card sets it. */
function ChoiceLabel({ choice }: { choice: ApprovalChoice }) {
  if (!choice.parts) return <>{choice.label}</>;
  const [before, command, after] = choice.parts;
  return (
    <>
      {before}
      <Text italic>{command}</Text>
      {after}
    </>
  );
}
