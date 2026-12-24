import { Box, Text } from 'ink';
import { useEffect, useState } from 'react';
import { credentialsPath, saveKey } from '../config/credentials';
import { KEY_PAGES } from '../llm/providers';
import { tildify } from '../util/format';
import { TextInput } from './input';
import { detab } from './markdown';
import { theme } from './theme';
import { PANEL_EDGE, textRows } from './viewport';

/**
 * What came of a pasted key: nothing typed or the box closed meanwhile (nothing to do), a problem to show, or saved
 * with a message to post.
 */
export type KeyOutcome = { kind: 'cancel' } | { kind: 'error'; error: string } | { kind: 'saved'; message: string };

/** How a key is checked and stored; tests pass fakes. */
export interface KeyStore {
  verify: (provider: string, key: string) => Promise<{ ok: boolean; detail: string }>;
  save: (provider: string, key: string) => void;
}

const realStore: KeyStore = {
  verify: async (provider, key) => (await import('../cli/setupprovider')).verifyKey(provider, key),
  save: (provider, key) => saveKey(provider, key),
};

/**
 * Check a pasted API key with the provider and save it only if the provider accepts it. `closed` aborts when the box
 * closes: a check that ends after that saves nothing, since closing the box is how the user takes the key back.
 */
export async function submitApiKey(
  provider: string,
  key: string,
  store: KeyStore = realStore,
  closed?: AbortSignal,
): Promise<KeyOutcome> {
  if (!key.trim()) return { kind: 'cancel' };
  const v = await store.verify(provider, key.trim());
  if (closed?.aborted) return { kind: 'cancel' };
  if (!v.ok) return { kind: 'error', error: `${v.detail} — try again, or esc to cancel` };
  try {
    store.save(provider, key.trim());
  } catch (e) {
    return { kind: 'error', error: `${(e as Error).message} — nothing saved; esc to cancel` };
  }
  return {
    kind: 'saved',
    message: `Connected ${provider}: ${v.detail}. Saved privately (${tildify(credentialsPath())}). Pick a model with /model.`,
  };
}

/** The text box's rows round its text. */
const TEXT_BOX_EDGE = 2;

/**
 * Fits the box into `maxRows` rows of `width` columns: its blank rows go first, and then where to get a key, once there
 * is an error to read instead. The text box gets the rows that are left, which show its hint whole.
 */
export function connectFit(
  words: { title: string; page?: string; error?: string },
  o: { width: number; maxRows: number },
): { spaced: boolean; page?: string; lines: number } {
  const rows = (texts: (string | undefined)[]) =>
    textRows(
      texts.filter((text) => text !== undefined),
      o.width - PANEL_EDGE,
    );
  const { title, page, error } = words;
  const spare = o.maxRows - TEXT_BOX_EDGE - 1 - rows([title, page, error]);
  const spaced = spare >= 2;
  if (spare >= 0) return { spaced, page, lines: 1 + spare - (spaced ? 2 : 0) };
  return { spaced, page: error === undefined ? page : undefined, lines: 1 };
}

/**
 * /connect <provider>: a masked input for an API key, with where to get one. Enter checks the key and saves it;
 * esc (handled by the App's keys) cancels, also while the key is being checked. `onClose` gets the notice to post when
 * a key was saved; it isn't called once the box is gone, when it would close whichever box came next.
 */
export function ConnectBox({
  provider,
  onClose,
  width = 80,
  maxRows = Number.POSITIVE_INFINITY,
}: {
  provider: string;
  onClose: (saved?: string) => void;
  /** The columns the box has, its bar and padding included. */
  width?: number;
  /** The rows it may take. */
  maxRows?: number;
}) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string>();
  const [closed] = useState(() => new AbortController());
  useEffect(() => () => closed.abort(), [closed]);
  const submit = async (key: string) => {
    if (key.trim()) setChecking(true);
    const r = await submitApiKey(provider, key, realStore, closed.signal);
    if (closed.signal.aborted) return;
    setChecking(false);
    // The provider's words are among them.
    if (r.kind === 'error') return setError(detab(r.error));
    onClose(r.kind === 'saved' ? r.message : undefined);
  };
  const title = `Connect ${provider}`;
  const page = KEY_PAGES[provider] ? `Create a key at ${KEY_PAGES[provider]}, then paste it here.` : undefined;
  const fit = connectFit({ title, page, error }, { width, maxRows });
  return (
    <Box
      backgroundColor={theme.panel}
      paddingX={1}
      paddingY={fit.spaced ? 1 : 0}
      flexDirection="column"
      marginBottom={1}
      borderStyle="bold"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={theme.accent}
    >
      <Text bold color={theme.cream}>
        {title}
      </Text>
      {fit.page ? <Text color={theme.faint}>{fit.page}</Text> : null}
      {error && !checking ? <Text color={theme.err}>{error}</Text> : null}
      {checking ? (
        <Text color={theme.muted}>Checking the key…</Text>
      ) : (
        <TextInput
          key={error ?? 'first'}
          active
          mask
          width={width - PANEL_EDGE}
          maxLines={fit.lines}
          prompt="key"
          placeholder="paste your API key (enter to check and save · esc to cancel)"
          onSubmit={(k) => void submit(k)}
        />
      )}
    </Box>
  );
}
