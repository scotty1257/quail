import type { Config } from '../config';
import { type MailHost, mailHost } from '../mail/account';
import { PROVIDERS, type Provider, providerOf } from '../mail/providers';
import type { CliArgs } from './args';
import { failWhenPrinted } from './fail';
import { say } from './print';
import { readSecret } from './setupprovider';

/** The owner at a terminal. A test answers in their place. */
export interface Terminal {
  isTerminal: boolean;
  /** Asks for a line. Rejects when the owner gives up, with Ctrl-C. */
  ask(question: string): Promise<string>;
  /** The same without showing what is typed. */
  askSecret(question: string): Promise<string>;
}

async function askLine(question: string): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  const gaveUp = new AbortController();
  lines.once('close', () => gaveUp.abort()); // Ctrl-C and Ctrl-D close it, and the question would wait for ever.
  try {
    return (await lines.question(question, { signal: gaveUp.signal })).trim();
  } finally {
    lines.close();
  }
}

const ownTerminal = (): Terminal => ({ isTerminal: !!process.stdin.isTTY, ask: askLine, askSecret: readSecret });

/** How long signing in both ways may take in all. */
const PATIENCE_MS = 90_000;
const patience = () => AbortSignal.timeout(PATIENCE_MS);

const USAGE = 'Usage: quail mail setup | quail mail test [--send] | quail mail remove';

/** What the owner said about their provider: the servers, and what to ask for next. */
interface Servers {
  imap: MailHost;
  smtp: MailHost;
  user?: string;
  provider?: Provider;
}

/** A server the owner types, with the usual port when they give none. Asks again until it is one. */
async function askHost(at: Terminal, question: string, port: number): Promise<MailHost> {
  for (;;) {
    const typed = await at.ask(question);
    const host = mailHost(typed) ?? mailHost(`${typed}:${port}`);
    if (host) return host;
    say(`That is not a server, such as mail.example.com or mail.example.com:${port}.`);
  }
}

async function askServers(at: Terminal): Promise<Servers> {
  const choices = [...PROVIDERS.map((p) => p.name.replace(/ Mail$/, '')), 'another'];
  const question = `Is it one of these? ${choices.map((name, i) => `${i + 1} ${name}`).join('  ')}: `;
  for (;;) {
    const choice = Number(await at.ask(question));
    const provider = PROVIDERS[choice - 1];
    if (provider) return { ...provider, provider };
    if (choice === choices.length) break;
    say(`Type a number from 1 to ${choices.length}.`);
  }
  const imap = await askHost(at, 'The server that receives (IMAP): ', 993);
  const smtp = await askHost(at, 'The server that sends (SMTP): ', 465);
  const user = await at.ask('The name you sign in with (Enter for your address): ');
  return { imap, smtp, ...(user ? { user } : {}) };
}

async function setUp(config: Config, at: Terminal): Promise<void> {
  if (!at.isTerminal)
    return failWhenPrinted("Type this in a terminal yourself: quail doesn't take a password from a script.");
  const { setUpMail } = await import('../mail/setup');
  const address = await at.ask('Your mail address: ');
  const known = providerOf(address);
  const { imap, smtp, user, provider } = known ? { ...known, user: undefined, provider: known } : await askServers(at);
  say(`${provider ? `${provider.name}. ` : ''}Quail reads at ${imap.host} and sends through ${smtp.host}.`);
  if (provider) say(provider.password);
  const password = await at.askSecret(provider ? 'App password: ' : 'Password: ');
  const result = await setUpMail({ address, password, user, imap, smtp, said: say, signal: patience() });
  if (!result.ok) return failWhenPrinted(result.text);
  say(result.text);
  if (!config.sources.mail)
    say("Quail doesn't read your mail yet. Turn on Mail on the Assistant page, or: quail config set sources.mail true");
}

async function test(config: Config, send: boolean, at: Terminal): Promise<void> {
  if (send && !at.isTerminal)
    return failWhenPrinted('Type this in a terminal yourself: quail asks before it sends a mail.');
  const { sendTryMail, testMail } = await import('../mail/setup');
  const result = await testMail(config, { said: say, signal: patience() });
  if (!result.ok) return failWhenPrinted(result.text);
  say(result.text);
  if (!send) return;
  const answer = await at.ask(`Send a mail to ${config.mail.address}, from you? [y/N] `);
  if (!/^y(?:es)?$/i.test(answer)) return say('Nothing was sent.');
  const sent = await sendTryMail(config, patience());
  if (sent.ok) say(sent.text);
  else failWhenPrinted(sent.text);
}

async function remove(config: Config): Promise<void> {
  const { removeMail } = await import('../mail/setup');
  const { ok, text } = removeMail(config);
  if (ok) say(text);
  else failWhenPrinted(text);
}

/** `quail mail setup`, `quail mail test [--send]`, `quail mail remove`. */
export async function mailCommand(config: Config, { rest, values }: CliArgs, at: Terminal = ownTerminal()) {
  // One word and no more: a password typed after it would be in `ps` and in the shell's history.
  const [action, ...more] = rest;
  if (more.length) return failWhenPrinted(USAGE);
  if (action === 'test') return unlessGivenUp(test(config, values.send === true, at), 'Nothing was sent.');
  if (action === 'remove') return remove(config);
  if (action !== 'setup') return failWhenPrinted(USAGE);
  return unlessGivenUp(setUp(config, at), 'Nothing was saved.');
}

/** `asking`, and what to say when the owner gives up at one of its questions. Any other error is a bug, and stays one. */
async function unlessGivenUp(asking: Promise<void>, soFar: string): Promise<void> {
  try {
    await asking;
  } catch (e) {
    if (!isGivingUp(e)) throw e;
    failWhenPrinted(`Cancelled. ${soFar}`);
  }
}

/** What readline and readSecret reject with on Ctrl-C. */
const isGivingUp = (e: unknown): boolean =>
  e instanceof Error && (e.name === 'AbortError' || e.message === 'cancelled');
