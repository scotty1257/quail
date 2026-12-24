import { Box, render, Text } from 'ink';
import { useRef, useState } from 'react';
import type { TrustNeeds } from '../settings';
import type { ConflictState } from './conflict';
import { useKeyInput } from './keyinput';
import { theme } from './theme';
import { TRUST_OPTIONS, type TrustChoice, trustPickerKey, trustPickerText } from './trustpicker';

/**
 * Asks at start-up whether to trust a project that wants to run its own setup (hooks, instructions, agents, skills,
 * language servers): what it wants, one per line, and the choices, "not now" first. Styled like the conflict dialog.
 */
export function TrustPicker({ needs, onChoose }: { needs: TrustNeeds; onChoose: (c: TrustChoice) => void }) {
  const [state, setState] = useState<ConflictState>({ sel: 0, offset: 0 });
  // When the picker appeared: keys typed while quail was starting must not answer it.
  const shownAt = useRef(Date.now());
  const text = trustPickerText(needs);

  useKeyInput((input, key) => {
    const r = trustPickerKey(state, input, key, Date.now() - shownAt.current);
    if ('choose' in r) onChoose(r.choose);
    else setState(r.state);
  });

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
      borderLeftColor={theme.warn}
    >
      <Text bold color={theme.warn}>
        {text.title}
      </Text>
      <Text color={theme.muted}>These stay off until you trust this project:</Text>
      <Box marginY={1} flexDirection="column">
        {text.needs.map((n) => (
          <Text key={n}>• {n}</Text>
        ))}
      </Box>
      {text.notes.map((n) => (
        <Text key={n} color={theme.muted}>
          {n}
        </Text>
      ))}
      <Box marginTop={text.notes.length ? 1 : 0} flexDirection="column">
        {TRUST_OPTIONS.map((o, k) => (
          <Text key={o.value}>
            <Text color={k === state.sel ? theme.accent : theme.faint}>{k === state.sel ? '❯ ' : '  '}</Text>
            <Text color={k === state.sel ? theme.cream : theme.muted}>
              {k + 1}. {o.label}
            </Text>
          </Text>
        ))}
      </Box>
      <Text color={theme.faint}>↑↓ select · enter confirm · esc not now</Text>
    </Box>
  );
}

/**
 * Show the trust picker below the prompt (not on the alternate screen) and wait for the answer. It is cleared and
 * unmounted before the session's own UI mounts.
 */
export async function askTrust(needs: TrustNeeds): Promise<TrustChoice> {
  let choose: (c: TrustChoice) => void = () => {};
  const chosen = new Promise<TrustChoice>((resolve) => {
    choose = resolve;
  });
  const ink = render(<TrustPicker needs={needs} onChoose={(c) => choose(c)} />, {
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const choice = await chosen;
  ink.clear();
  ink.unmount();
  await ink.waitUntilExit().catch(() => {});
  return choice;
}
