import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotDone } from '../src/autonomy/effect';
import { DEFAULTS, loadConfig } from '../src/config';
import { CONFIG_FIELDS } from '../src/config/fields';
import { type MailAccount, mailAccount, passwordText, readMailPassword } from '../src/mail/account';
import { openOutbox } from '../src/mail/send';
import { removeMail, setUpMail, testMail } from '../src/mail/setup';
import { configPath, mailPasswordPath } from '../src/paths';
import { writePrivateFile } from '../src/privatefs';
import { childEnv } from '../src/util/childenv';
import { startMailServer } from './fakes/mail-server';

/*
 * I18 of the assistant's contract: the password of the owner's mail is in one file that only the owner can read, and
 * goes from there to the mail server. It is in no environment, log, config, sentence or error.
 */

const PASSWORD = 'correct-horse-battery';
let server: Awaited<ReturnType<typeof startMailServer>>;
/** Everything that was printed, whoever printed it. */
let printed: string[] = [];

beforeEach(async () => {
  server = await startMailServer();
  server.box.password = PASSWORD;
  printed = [];
  const keep = (text: unknown) => {
    printed.push(String(text));
    return true;
  };
  vi.spyOn(process.stdout, 'write').mockImplementation(keep);
  vi.spyOn(process.stderr, 'write').mockImplementation(keep);
  for (const how of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, how).mockImplementation(keep);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
  for (const path of [configPath(), mailPasswordPath()]) rmSync(path, { force: true });
});

const signal = new AbortController().signal;
const setUp = (password = PASSWORD) => {
  const said: string[] = [];
  const { address, imap, smtp } = server.account;
  return setUpMail({ address, password, imap, smtp, said: (line) => said.push(line), signal }).then((result) => ({
    ...result,
    said,
  }));
};
/** The password as it is typed, and as SMTP and IMAP put it on the wire. */
const forms = (password: string) => [
  password,
  Buffer.from(password).toString('base64').replace(/=+$/, ''),
  Buffer.from(`\0me@example.com\0${password}`).toString('base64'),
];
const expectNone = (text: string, password = PASSWORD) => {
  for (const form of forms(password)) expect(text).not.toContain(form);
};
/** An error with all it holds: its stack, its cause, and properties that inspect leaves out by itself. */
const wholeOf = (e: unknown) => inspect(e, { depth: null, showHidden: true, getters: true });
const filesUnder = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => join(f.parentPath, f.name));

describe('the password of the mail', () => {
  it('is in its own file, which only the owner can read, and in no other', async () => {
    expect(await setUp()).toMatchObject({ ok: true });
    expect(readFileSync(mailPasswordPath(), 'utf8')).toBe(passwordText(server.account, PASSWORD));
    expect(statSync(mailPasswordPath()).mode & 0o777).toBe(0o600);
    const others = filesUnder(homedir()).filter((path) => path !== mailPasswordPath());
    expect(others).toContain(configPath());
    for (const path of others) expectNone(readFileSync(path, 'latin1'));
    removeMail(loadConfig());
    for (const path of filesUnder(homedir())) expectNone(readFileSync(path, 'latin1'));
  });

  it('is in no environment, neither of quail nor of what it starts', async () => {
    await setUp();
    const outbox = await openOutbox(server.account);
    await outbox.inSent('a@example.com');
    expectNone(JSON.stringify([process.env, childEnv(), process.argv, process.execArgv]));
  });

  it('is in nothing that is said or printed when all goes well', async () => {
    const { text, said } = await setUp();
    const tested = await testMail(loadConfig(), { said: (line) => said.push(line), signal });
    const outbox = await openOutbox(server.account);
    const mail = { messageId: 'a-mail@example.com', to: ['ana@example.com'], cc: [], subject: 'Hi', text: 'Hi' };
    await outbox.send(mail, signal);
    await outbox.append('sent', mail);
    expectNone([text, tested.text, ...said, inspect(outbox, { depth: null, showHidden: true })].join('\n'));
    // Not a word from either package: imapflow logs to stdout unless it is told not to.
    expect(printed).toEqual([]);
  });

  it('is in no error, though the server repeats what it was sent', async () => {
    const [plain, , line] = forms(PASSWORD);
    server.box.noEntry = `[AUTHENTICATIONFAILED] LOGIN me@example.com ${plain}`;
    server.box.noSending = `535 5.7.8 AUTH PLAIN ${line} ${plain}`;
    writePrivateFile(mailPasswordPath(), passwordText(server.account, PASSWORD));
    const outbox = await openOutbox(server.account);
    const mail = { messageId: 'a-mail@example.com', to: ['ana@example.com'], cc: [], subject: 'Hi', text: 'Hi' };
    for (const box of [{ password: 'changed' }, { password: PASSWORD, toSend: { password: 'changed' } }]) {
      Object.assign(server.box, box);
      expectNone(wholeOf(await setUp()));
      for (const work of [
        () => outbox.send(mail, signal),
        () => outbox.append('drafts', mail),
        () => outbox.inSent(mail.messageId),
        () => outbox.file([mail.messageId], 'read', { from: new Map([[mail.messageId, 'ana@example.com']]) }),
      ])
        expectNone(wholeOf(await work().catch((e: unknown) => e)));
    }
    expectNone(printed.join('\n'));
  });

  it('is in no error when the line drops in the middle of signing in', async () => {
    const dropping = [setUp(), openOutbox(server.account).catch((e: unknown) => e)];
    server.cut();
    await server.close();
    for (const ended of await Promise.all(dropping)) expectNone(wholeOf(ended));
    expectNone(printed.join('\n'));
    server = await startMailServer();
  });

  it('is no setting: the settings page and quail config have none to show', () => {
    expect(Object.keys(DEFAULTS.mail)).toEqual(['address', 'user', 'imap', 'smtp', 'trust']);
    const shown = CONFIG_FIELDS.filter((f) => f.key.startsWith('mail.'));
    expect(shown.map((f) => f.key)).toEqual(['mail.address', 'mail.user', 'mail.imap', 'mail.smtp', 'mail.trust']);
  });

  it('says how to get one when it is missing, empty or unreadable, and not what is in the file', () => {
    const read = () => readMailPassword(server.account);
    expect(read).toThrow('Quail has no password for your mail. Run quail mail setup.');
    writePrivateFile(mailPasswordPath(), '\n');
    expect(read).toThrow('Quail has no password for your mail. Run quail mail setup.');
    writePrivateFile(mailPasswordPath(), passwordText(server.account, ' with spaces '));
    expect(read()).toBe(' with spaces ');
    chmodSync(mailPasswordPath(), 0);
    expect(read).toThrow(/^Quail can't read the password of your mail \(EACCES\)\. Run quail mail setup\.$/);
  });

  it('goes to no server but the ones it was saved for, though a quail still runs with the settings before', async () => {
    const accountNow = () => mailAccount(loadConfig()) as MailAccount;
    await setUp();
    const before = accountNow();
    const second = await startMailServer();
    second.box.password = 'the-second-password';
    const { address, imap, smtp } = second.account;
    expect(await setUpMail({ address, password: second.box.password, imap, smtp, signal })).toMatchObject({ ok: true });

    server.box.asked.length = 0;
    const e = await openOutbox(before)
      .then((outbox) => outbox.inSent('a@example.com'))
      .catch((e: unknown) => e);
    expect(server.box.asked).toEqual([]);
    expect(e).toBeInstanceOf(NotDone);
    expect((e as Error).message).toBe(
      'The password quail has is for another mail account or server. Run quail mail setup, or restart quail if you just did.',
    );
    expect(await (await openOutbox(accountNow())).inSent('a@example.com')).toBe(false);
    await second.close();
  });

  it.each<[string, Partial<MailAccount>]>([
    ['address', { address: 'other@example.com' }],
    ['server that receives', { imap: { host: 'mail.example.net', port: 993 } }],
    ['server that sends', { smtp: { host: '127.0.0.1', port: 465 } }],
  ])('is for one account: not with another %s', async (_, other) => {
    await setUp();
    expect(readMailPassword({ ...server.account, user: 'me' })).toBe(PASSWORD);
    expect(() => readMailPassword({ ...server.account, ...other })).toThrow(/^The password quail has is for another/);
  });

  it('stays with its account when only capital letters differ, which config.toml does not keep for a server', () => {
    const imap = { host: 'IMAP.Example.com', port: 993 };
    writePrivateFile(mailPasswordPath(), passwordText({ ...server.account, imap }, PASSWORD));
    expect(readMailPassword({ ...server.account, imap: { ...imap, host: 'imap.example.com' } })).toBe(PASSWORD);
  });
});

describe('the source', () => {
  const root = join(__dirname, '..');
  const sources = filesUnder(join(root, 'src')).filter((path) => /\.tsx?$/.test(path));
  const naming = (what: RegExp) =>
    sources
      .filter((path) => what.test(readFileSync(path, 'utf8')))
      .map((path) => relative(root, path))
      .sort();

  it('opens the file in two places: where it is read, and where it is written and deleted', () => {
    expect(existsSync(join(root, 'src/mail/account.ts'))).toBe(true);
    expect(naming(/mailPasswordPath|['"`/]mail-password/)).toEqual([
      'src/mail/account.ts',
      'src/mail/setup.ts',
      'src/paths.ts',
    ]);
  });

  it('connects with connectionOptions alone, which gives neither package a logger', () => {
    const connecting = naming(/new (?:ImapFlow|SMTPConnection)\(|createTransport\(/);
    expect(connecting).toContain('src/mail/send.ts');
    for (const path of connecting) {
      const text = readFileSync(join(root, path), 'utf8');
      expect(text, path).toMatch(/\bconnectionOptions\(/);
      expect(text, path).not.toMatch(/\b(?:logger|emitLogs|logRaw|transactionLog|createTransport)\b/);
    }
  });
});
