import { Box, Text } from 'ink';
import { useRef, useState } from 'react';
import wrapAnsi from 'wrap-ansi';
import { rerunQuestion } from '../agent/rerun';
import type { ApprovalAnswer, ApprovalRequest } from '../agent/session';
import { type ApprovalChoice, approvalChoices } from '../interaction/approvals';
import { TextInput } from './input';
import { useKeyInput } from './keyinput';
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
  const [sel, setSel] = useState(0);
  // When this request appeared: keys typed ahead of it must not answer it.
  const shown = useRef<{ req: ApprovalRequest; at: number }>({ req, at: Date.now() });
  if (shown.current.req !== req) shown.current = { req, at: Date.now() };
  const [offset, setOffset] = useState(0);
  const [feedback, setFeedback] = useState(false);
  // run_command: change the command before running it.
  const [editing, setEditing] = useState(false);
  const verb = toolVerb[req.tool.name] ?? req.tool.name;
  const isPlan = req.tool.name === 'exit_plan';
  const blocked = req.sandboxBlocked;
  // The answers offered here are the same ones the Mac helper offers (src/interaction/approvals.ts).
  const options = approvalChoices(req);
  // The e key opens the editor only when the list offers it, so the rule lives in one place.
  const canEdit = options.some((o) => o.answer === 'edit');

  const choose = (k: number) => {
    const a = options[k].answer;
    if (a === 'feedback') setFeedback(true);
    else if (a === 'edit') setEditing(true);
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
  const scrollBy = (d: number) => setOffset((o) => Math.max(0, Math.min(o + d, rows.length - (fit - 1))));

  useKeyInput(
    (input, key) => {
      if (scrolls && (key.pageUp || key.pageDown)) return scrollBy(key.pageUp ? -(fit - 2) : fit - 2);
      if (scrolls && key.shift && (key.upArrow || key.downArrow)) return scrollBy(key.upArrow ? -1 : 1);
      if (key.upArrow) return setSel((s) => (s - 1 + options.length) % options.length);
      if (key.downArrow) return setSel((s) => (s + 1) % options.length);
      if (!canAnswerApproval(key, Date.now() - shown.current.at)) return;
      if (key.return) choose(sel);
      else if (key.escape) onAnswer('no');
      else if (/^[1-9]$/.test(input) && Number(input) <= options.length) choose(Number(input) - 1);
      else if (input === 'y') onAnswer('yes');
      else if (input === 'e' && canEdit) setEditing(true);
      else if (input === 'n') onAnswer('no');
    },
    { isActive: !feedback && !editing },
  );

  useKeyInput(
    (_input, key) => {
      if (key.escape) {
        setFeedback(false);
        setEditing(false);
      }
    },
    { isActive: feedback || editing },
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
          <Text color={theme.faint}>{JSON.stringify(req.args).slice(0, 300)}</Text>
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
      {editing ? (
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
      ) : feedback ? (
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
