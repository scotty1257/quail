import chalk from 'chalk';
import { credentialsPath, maskKey, saveKey, storedKey } from './credentials';
import { KEY_PAGES, listProviders, remoteModel } from './llm/providers';
import { theme } from './ui/theme';

/** Read a secret from the terminal without echoing it (• per character), or from a pipe. */
export async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const done = (v: string | undefined) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      if (v === undefined) reject(new Error('cancelled'));
      else resolve(v.trim());
    };
    const onData = (d: Buffer) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u0003' || ch === '\u001b') return done(undefined);
        if (ch === '\u007f' || ch === '\b') {
          if (value) {
            value = value.slice(0, -1);
            process.stderr.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
          process.stderr.write('•');
        }
      }
    };
    stdin.on('data', onData);
  });
}

/** Check a key with the provider before saving it. OpenRouter and NVIDIA are checked; others are saved as given. */
export async function verifyKey(provider: string, key: string): Promise<{ ok: boolean; detail: string }> {
  if (provider === 'nvidia') {
    const { checkNvidiaKey } = await import('./llm/nvidia');
    const r = await checkNvidiaKey(key);
    return r.ok ? { ok: true, detail: 'key accepted' } : { ok: false, detail: r.error };
  }
  if (provider !== 'openrouter') return { ok: true, detail: 'saved (not checked: no key endpoint for this provider)' };
  const { checkOpenRouterKey } = await import('./llm/openrouter');
  const r = await checkOpenRouterKey(key);
  if (!r.ok) return { ok: false, detail: r.error };
  const credit = typeof r.remaining === 'number' ? ` · $${r.remaining.toFixed(2)} credit left` : '';
  return { ok: true, detail: `key accepted${r.label ? ` (${r.label})` : ''}${credit}` };
}

/** `quail setup <provider> [--remove]`: ask for the key, check it, save it. */
export async function setupProvider(provider: string, remove: boolean): Promise<number> {
  const known = listProviders().map((p) => p.name);
  const ok = (s: string) => chalk.hex(theme.ok)(s);
  const err = (s: string) => chalk.hex(theme.err)(s);
  const dim = (s: string) => chalk.hex(theme.faint)(s);
  if (!known.includes(provider)) {
    process.stderr.write(
      err(`No provider "${provider}". Known: ${known.join(', ')} (add more under [providers] in the config).\n`),
    );
    return 1;
  }
  // saveKey refuses to overwrite a credentials.json it can't parse (it would lose the other keys); say so plainly.
  const save = (k: string | undefined): boolean => {
    try {
      saveKey(provider, k);
      return true;
    } catch (e) {
      process.stderr.write(err(`✗ ${(e as Error).message} — nothing saved.\n`));
      return false;
    }
  };
  if (remove) {
    if (!save(undefined)) return 1;
    console.log(`Removed the saved ${provider} key.`);
    return 0;
  }
  const r = remoteModel(`${provider}/x`)!;
  const saved = storedKey(provider);
  if (r.apiKey && r.apiKey !== saved)
    console.log(
      dim(
        `A ${provider} key is already set in your environment or config (${maskKey(r.apiKey)}); it takes precedence over a saved one.`,
      ),
    );
  if (KEY_PAGES[provider]) console.log(dim(`Create a key at ${KEY_PAGES[provider]}`));
  let key: string;
  try {
    key = await readSecret(`${provider} API key: `);
  } catch {
    console.log('Cancelled.');
    return 1;
  }
  if (!key) {
    process.stderr.write(err('No key entered.\n'));
    return 1;
  }
  const v = await verifyKey(provider, key);
  if (!v.ok) {
    process.stderr.write(err(`✗ ${v.detail} — nothing saved.\n`));
    return 1;
  }
  if (!save(key)) return 1;
  console.log(`${ok('✓')} ${provider}: ${v.detail}. Saved to ${credentialsPath()} (only you can read it).`);
  console.log(dim(`Choose a model with /model in quail, or: quail models ${provider} <search>`));
  return 0;
}
