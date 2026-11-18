import { Box, Text, useInput } from 'ink';
import { useState } from 'react';
import type { ApprovalAnswer, ApprovalRequest } from '../agent/session';
import { TextInput } from './input';
import { riskColor, theme, toolVerb } from './theme';

const titles: Record<string, string> = {
  edit_file: 'Edit file',
  write_file: 'Write file',
  run_command: 'Run command',
  web_search: 'Search the web',
  fetch_url: 'Fetch URL',
};

export function Approval({
  req,
  onAnswer,
  autoAvailable,
}: {
  req: ApprovalRequest;
  onAnswer: (a: ApprovalAnswer) => void;
  autoAvailable: boolean;
}) {
  const [sel, setSel] = useState(0);
  const [feedback, setFeedback] = useState(false);
  const verb = toolVerb[req.tool.name] ?? req.tool.name;
  const options: { label: string; answer: ApprovalAnswer | 'feedback' }[] = [
    { label: 'Yes', answer: 'yes' },
    ...(req.reason ? [] : [{ label: `Yes, and don't ask again for ${verb.toLowerCase()} this session`, answer: 'always' as const }]),
    { label: 'No, tell quail what to do instead', answer: 'feedback' },
  ];

  const choose = (k: number) => {
    const a = options[k].answer;
    if (a === 'feedback') setFeedback(true);
    else onAnswer(a);
  };

  useInput(
    (input, key) => {
      if (key.upArrow) setSel((s) => (s - 1 + options.length) % options.length);
      else if (key.downArrow) setSel((s) => (s + 1) % options.length);
      else if (key.return) choose(sel);
      else if (key.escape) onAnswer('no');
      else if (/^[1-9]$/.test(input) && Number(input) <= options.length) choose(Number(input) - 1);
      else if (input === 'y') onAnswer('yes');
      else if (input === 'n') onAnswer('no');
    },
    { isActive: !feedback },
  );

  useInput(
    (_input, key) => {
      if (key.escape) setFeedback(false);
    },
    { isActive: feedback },
  );

  const color = riskColor[req.risk];
  const isCommand = req.tool.name === 'run_command';

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1} marginBottom={1}>
      <Text>
        <Text bold color={color}>
          {titles[req.tool.name] ?? verb}
        </Text>
        {!isCommand && req.label ? <Text color={theme.muted}> {req.label}</Text> : null}
      </Text>
      {isCommand ? (
        <Box marginY={1} paddingX={1}>
          <Text color={theme.cream}>$ {String(req.args.command)}</Text>
        </Box>
      ) : req.preview ? (
        <Box marginY={1} flexDirection="column">
          <Text>{req.preview}</Text>
        </Box>
      ) : (
        <Box marginY={1}>
          <Text color={theme.faint}>{JSON.stringify(req.args).slice(0, 300)}</Text>
        </Box>
      )}
      {req.reason ? (
        <Box marginBottom={1}>
          <Text color={theme.warn}>▲ Needs your OK even in auto mode: {req.reason}</Text>
        </Box>
      ) : null}
      {feedback ? (
        <Box flexDirection="column">
          <Text color={theme.muted}>What should quail do instead? (esc to go back)</Text>
          <TextInput active onSubmit={(t) => onAnswer({ feedback: t })} placeholder="e.g. use pnpm instead" />
        </Box>
      ) : (
        <Box flexDirection="column">
          <Text color={theme.text}>Do you want to proceed?</Text>
          {options.map((o, k) => (
            <Text key={k}>
              <Text color={k === sel ? theme.accent : theme.faint}>{k === sel ? '❯ ' : '  '}</Text>
              <Text color={k === sel ? theme.cream : theme.muted}>
                {k + 1}. {o.label}
              </Text>
            </Text>
          ))}
          {autoAvailable && !req.reason ? <Text color={theme.faint}>shift+tab to turn on auto mode</Text> : null}
        </Box>
      )}
    </Box>
  );
}
