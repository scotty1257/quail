import { Box, Text } from 'ink';
import { useRef, useState } from 'react';
import wrapAnsi from 'wrap-ansi';
import { rerunQuestion } from '../agent/rerun';
import type { ApprovalAnswer, ApprovalRequest } from '../agent/session';
import { argsJson } from '../interaction/approvalargs';
import { type ApprovalChoice, approvalChoices } from '../interaction/approvals';
import { TextInput } from './input';
import { useKeyInput, useShownFor } from './keyinput';
import { detab, renderMarkdown } from './markdown';
import { riskColor, theme, toolVerb } from './theme';
import { canAnswerApproval } from './typeahead';

const titles: Record<string, string> = {
  edit_file: 'Edit file',
  write_file: 'Write file',
  run_command: 'Run command',
  screen: 'Use an app',
  web_search: 'Search the web',
  fetch_url: 'Fetch URL',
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
}

const opened = (req: ApprovalRequest): BoxState => ({ req, list: {}, sel: 0, offset: 0 });

export function Approval({
  req,
  onAnswer,
  autoAvailable,
  auto,
  width = 80,
  maxPreviewLines = 30,
}: {
  req: ApprovalRequest;
  onAnswer: (a: ApprovalAnswer) => void;
  autoAvailable: boolean;
  /** Whether auto mode is on: only then does the reason say that quail asks in spite of it. */
  auto: boolean;
  width?: number;
  /** Preview rows that fit on screen with the question and options; longer previews scroll (PgUp/PgDn). */
  maxPreviewLines?: number;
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
  const { list, sel, offset, typing } = box.current;
  // Keys typed ahead of the list must not answer it.
  const shownFor = useShownFor(list);
  const verb = toolVerb[req.tool.name] ?? req.tool.name;
  const isPlan = req.tool.name === 'exit_plan';
  const blocked = req.sandboxBlocked;
  // The answers offered here are the same ones the Mac helper offers (src/interaction/approvals.ts).
  const options = approvalChoices(req);
  // The e key opens the editor only when the list offers it, so the rule lives in one place.
  const canEdit = options.some((o) => o.answer === 'edit');

  const choose = (k: number) => {
    const a = options[k].answer;
    if (a === 'feedback' || a === 'edit') show({ typing: a });
    else onAnswer(a);
  };

  // The preview as screen rows (wrapped to the box), and the window of it that is shown.
  const isCmd = req.tool.name === 'run_command';
  const previewText = isPlan
    ? renderMarkdown(String(req.preview ?? req.args.plan ?? ''), Math.max(30, width - 6))
    : !isCmd && req.preview
      ? detab(String(req.preview))
      : '';
  const rows = previewText
    ? wrapAnsi(previewText, Math.max(20, width - 6), { hard: true, trim: false }).split('\n')
    : [];
  const fit = Math.max(4, maxPreviewLines);
  const scrolls = rows.length > fit;
  const shownRows = scrolls ? rows.slice(offset, offset + fit - 1) : rows;
  const scrollBy = (d: number) =>
    show({ offset: Math.max(0, Math.min(box.current.offset + d, rows.length - (fit - 1))) });

  useKeyInput(
    (input, key) => {
      const now = box.current;
      // A text box may have opened on a key from this same read; what follows it is not for the list.
      if (now.typing) return;
      if (scrolls && (key.pageUp || key.pageDown)) return scrollBy(key.pageUp ? -(fit - 2) : fit - 2);
      if (scrolls && key.shift && (key.upArrow || key.downArrow)) return scrollBy(key.upArrow ? -1 : 1);
      if (key.upArrow) return show({ sel: (now.sel - 1 + options.length) % options.length });
      if (key.downArrow) return show({ sel: (now.sel + 1) % options.length });
      if (!canAnswerApproval(key, shownFor())) return;
      if (key.return) choose(now.sel);
      else if (key.escape) onAnswer('no');
      else if (/^[1-9]$/.test(input) && Number(input) <= options.length) choose(Number(input) - 1);
      else if (input === 'y') onAnswer('yes');
      else if (input === 'e' && canEdit) show({ typing: 'edit' });
      else if (input === 'n') onAnswer('no');
    },
    { isActive: !typing },
  );

  useKeyInput(
    (_input, key) => {
      if (key.escape) show({ typing: undefined, list: {} });
    },
    { isActive: !!typing },
  );

  const color = riskColor[req.risk];
  const isCommand = req.tool.name === 'run_command';

  return (
    <Box
      flexDirection="column"
      backgroundColor={theme.panel}
      paddingX={1}
      paddingY={1}
      marginBottom={1}
      borderStyle="bold"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={color}
    >
      <Text>
        {req.agent ? <Text color={theme.think}>[{req.agent} agent] </Text> : null}
        <Text bold color={isPlan ? theme.accent : color}>
          {titles[req.tool.name] ?? verb}
        </Text>
        {!isCommand && !isPlan && req.label ? <Text color={theme.muted}> {req.label}</Text> : null}
      </Text>
      {isPlan || (!isCommand && req.preview) ? (
        <Box marginY={1} flexDirection="column" backgroundColor={theme.panel2} paddingX={1}>
          <Text>{shownRows.join('\n')}</Text>
          {scrolls ? (
            <Text color={theme.faint}>
              {`── lines ${offset + 1}–${Math.min(rows.length, offset + fit - 1)} of ${rows.length} · PgUp/PgDn to scroll ──`}
            </Text>
          ) : null}
        </Box>
      ) : isCommand ? (
        <Box marginY={1} paddingX={1} backgroundColor={theme.panel2}>
          <Text color={theme.cream}>$ {detab(String(req.args.command))}</Text>
        </Box>
      ) : (
        <Box marginY={1}>
          <Text color={theme.faint}>{argsJson(req.args, 300)}</Text>
        </Box>
      )}
      {blocked ? (
        <Box marginBottom={1} flexDirection="column">
          <Text color={theme.warn}>▲ {rerunQuestion(blocked)}</Text>
          {blocked.network ? <Text color={theme.warn}>▲ It will have the network: {blocked.network}.</Text> : null}
        </Box>
      ) : req.reason ? (
        <Box marginBottom={1}>
          <Text color={theme.warn}>
            ▲ Needs your OK{auto ? ' even in auto mode' : ''}: {req.reason}
          </Text>
        </Box>
      ) : null}
      {typing === 'edit' ? (
        <Box flexDirection="column">
          <Text color={theme.muted}>Edit the command, then enter to run it (esc to go back)</Text>
          <TextInput
            active
            initialValue={String(req.args.command)}
            prompt="$"
            onSubmit={(t) =>
              t.trim() === String(req.args.command).trim() ? onAnswer('yes') : onAnswer({ edit: { command: t.trim() } })
            }
          />
        </Box>
      ) : typing === 'feedback' ? (
        <Box flexDirection="column">
          <Text color={theme.muted}>
            {isPlan ? 'What should change in the plan?' : 'What should quail do instead?'} (esc to go back)
          </Text>
          <TextInput
            active
            onSubmit={(t) => onAnswer({ feedback: t })}
            placeholder={isPlan ? 'e.g. keep the old API working too' : 'e.g. use pnpm instead'}
          />
        </Box>
      ) : (
        <Box flexDirection="column">
          {blocked ? null : <Text color={theme.text}>{isPlan ? 'Approve this plan?' : 'Do you want to proceed?'}</Text>}
          {options.map((o, k) => (
            <Text key={k}>
              <Text color={k === sel ? theme.accent : theme.faint}>{k === sel ? '❯ ' : '  '}</Text>
              <Text color={k === sel ? theme.cream : theme.muted}>
                {k + 1}. <ChoiceLabel choice={o} />
              </Text>
            </Text>
          ))}
          {autoAvailable && !req.reason && !isPlan ? (
            <Text color={theme.faint}>shift+tab to turn on auto mode</Text>
          ) : null}
        </Box>
      )}
    </Box>
  );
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
