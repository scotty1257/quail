import chalk from 'chalk';
import type { Config } from '../config';
import { credentialsPath, maskKey, saveKey, storedKey } from '../config/credentials';
import { theme } from '../style';
import { searchProvider, tinyfishKeyUsable, tinyfishSearch } from '../tools/web';
import { readSecret } from './setupprovider';

/** Where a TinyFish key is made (the dashboard's API keys page). */
const KEY_PAGE = 'https://agent.tinyfish.ai';

/**
 * Check a TinyFish key with one real search before it is saved, so a mistyped key isn't stored. TinyFish has no
 * key-only endpoint, so the check spends one search of the daily allowance.
 */
export async function checkTinyfishKey(key: string): Promise<{ ok: boolean; detail: string }> {
  // Worded here and never echoed: a pasted key with a stray character is still mostly a secret.
  if (!tinyfishKeyUsable(key))
    return { ok: false, detail: `That key has a character an API key can't contain; copy it again from ${KEY_PAGE}` };
  try {
    const hits = await tinyfishSearch(key, 'local llm', AbortSignal.timeout(20000));
    return { ok: true, detail: `key accepted, a test search found ${hits.length} results` };
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 401)
      return { ok: false, detail: `TinyFish refused the key (HTTP 401); copy it again from ${KEY_PAGE}` };
    if (status) return { ok: false, detail: (e as Error).message };
    return { ok: false, detail: `Couldn't reach TinyFish to check the key: ${(e as Error).message}` };
  }
}

/** Where searches go now that a key is saved: TinyFish, or why not (web.provider names another service). */
function providerNote(config: Config): string {
  if (searchProvider(config) === 'tinyfish') return 'Web search now uses TinyFish.';
  return `web.provider is "${config.web.provider}", so web search doesn't use TinyFish; to change that: quail config set web.provider auto`;
}

/**
 * `quail setup tinyfish [--remove]`: read a key without echoing it (or from a pipe), check it with one search, and save
 * it to credentials.json only when the check passes. `readKey` lets a test hand in the key without a terminal.
 */
export async function setupTinyfish(
  config: Config,
  remove: boolean,
  readKey: () => Promise<string> = () => readSecret('TinyFish API key: '),
): Promise<number> {
  const ok = (s: string) => chalk.hex(theme.ok)(s);
  const err = (s: string) => chalk.hex(theme.err)(s);
  const dim = (s: string) => chalk.hex(theme.faint)(s);
  // saveKey refuses to overwrite a credentials.json it can't parse (it would lose the other keys); say so plainly.
  const save = (k: string | undefined): boolean => {
    try {
      saveKey('tinyfish', k);
      return true;
    } catch (e) {
      process.stderr.write(err(`✗ ${(e as Error).message} — nothing saved.\n`));
      return false;
    }
  };
  const envKey = process.env.TINYFISH_API_KEY;
  if (remove) {
    if (!save(undefined)) return 1;
    console.log('Removed the saved TinyFish key.');
    if (envKey) console.log(dim('TINYFISH_API_KEY is still set in your environment, so quail keeps using that key.'));
    return 0;
  }
  if (envKey && envKey !== storedKey('tinyfish'))
    console.log(
      dim(`TINYFISH_API_KEY is set in your environment (${maskKey(envKey)}); it takes precedence over a saved key.`),
    );
  console.log(dim(`Create a key on the API keys page at ${KEY_PAGE}`));
  let key: string;
  try {
    key = await readKey();
  } catch {
    console.log('Cancelled.');
    return 1;
  }
  if (!key) {
    process.stderr.write(err('No key entered.\n'));
    return 1;
  }
  const v = await checkTinyfishKey(key);
  if (!v.ok) {
    process.stderr.write(err(`✗ ${v.detail} — nothing saved.\n`));
    return 1;
  }
  if (!save(key)) return 1;
  console.log(
    `${ok('✓')} TinyFish: ${v.detail}. Saved ${maskKey(key)} to ${credentialsPath()} (only you can read it).`,
  );
  console.log(dim(providerNote(config)));
  return 0;
}
