import { Box, Text } from 'ink';
import { useEffect, useState } from 'react';
import { credentialsPath, saveKey } from '../config/credentials';
import { KEY_PAGES } from '../llm/providers';
import { tildify } from '../util/format';
import { TextInput } from './input';
import { theme } from './theme';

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

/**
 * /connect <provider>: a masked input for an API key, with where to get one. Enter checks the key and saves it;
 * esc (handled by the App's keys) cancels, also while the key is being checked. `onClose` gets the notice to post when
 * a key was saved; it isn't called once the box is gone, when it would close whichever box came next.
 */
export function ConnectBox({ provider, onClose }: { provider: string; onClose: (saved?: string) => void }) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string>();
  const [closed] = useState(() => new AbortController());
  useEffect(() => () => closed.abort(), [closed]);
  const submit = async (key: string) => {
    if (key.trim()) setChecking(true);
    const r = await submitApiKey(provider, key, realStore, closed.signal);
    if (closed.signal.aborted) return;
    setChecking(false);
    if (r.kind === 'error') return setError(r.error);
    onClose(r.kind === 'saved' ? r.message : undefined);
  };
  return (
    <Box
      backgroundColor={theme.panel}
      paddingX={1}
      paddingY={1}
      flexDirection="column"
      marginBottom={1}
      borderStyle="bold"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={theme.accent}
    >
      <Text bold color={theme.cream}>
        Connect {provider}
      </Text>
      {KEY_PAGES[provider] ? (
        <Text color={theme.faint}>Create a key at {KEY_PAGES[provider]}, then paste it here.</Text>
      ) : null}
      {error && !checking ? <Text color={theme.err}>{error}</Text> : null}
      {checking ? (
        <Text color={theme.muted}>Checking the key…</Text>
      ) : (
        <TextInput
          key={error ?? 'first'}
          active
          mask
          prompt="key"
          placeholder="paste your API key (enter to check and save · esc to cancel)"
          onSubmit={(k) => void submit(k)}
        />
      )}
    </Box>
  );
}
