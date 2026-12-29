import dns from 'node:dns';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCliArgs } from '../src/cli/args';
import { commandFor } from '../src/cli/commands';
import { refuseUnreadFlags } from '../src/cli/flags';
import { mailCommand } from '../src/cli/mail';
import { DEFAULTS, loadConfig } from '../src/config';
import type { MailAccount } from '../src/mail/account';
import { PROVIDERS, providerOf } from '../src/mail/providers';
import { setUpMail, trustedName } from '../src/mail/setup';
import { configPath, mailPasswordPath } from '../src/paths';
import { putStateRow } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { noteWritten } from '../src/store/nudges';
import { type FakeMail, startMailServer } from './fakes/mail-server';

/** Hears of each file quail is about to write, and can keep it from being written. */
let beforeWriting: (path: string) => void = () => {};
vi.mock('../src/privatefs', async (original) => {
  const real = await original<typeof import('../src/privatefs')>();
  return {
    ...real,
    writePrivateFile: (path: string, data: string) => {
      beforeWriting(path);
      real.writePrivateFile(path, data);
    },
  };
});

let server: Awaited<ReturnType<typeof startMailServer>>;
/** Hosts by another name, so the real providers can be tried without a connection to them. */
const elsewhere = new Map<string, { host: string; port: number }>();
vi.mock('../src/mail/account', async (original) => {
  const real = await original<typeof import('../src/mail/account')>();
  const there = (at: MailAccount['imap']) => elsewhere.get(at.host) ?? at;
  return {
    ...real,
    connectionOptions: (a: MailAccount) => real.connectionOptions({ imap: there(a.imap), smtp: there(a.smtp) }),
  };
});

/** What the terminal shows, and what is typed there. */
let screen: string[] = [];
let isTerminal = true;
const terminal = (answers: Record<string, string>) => {
  const typed = (question: string) => {
    const [, answer] = Object.entries(answers).find(([start]) => question.startsWith(start)) ?? [];
    if (answer === undefined) throw new Error(`nobody answers "${question}"`);
    return answer;
  };
  return {
    isTerminal,
    ask: async (question: string) => {
      const answer = typed(question);
      if (answer === 'Ctrl-C') throw new DOMException('The operation was aborted', 'AbortError'); // As readline does.
      screen.push(question + answer);
      return answer;
    },
    askSecret: async (question: string) => {
      const answer = typed(question);
      if (answer === 'Ctrl-C') throw new Error('cancelled'); // As readSecret does.
      screen.push(question + '•'.repeat(answer.length));
      return answer;
    },
  };
};
const quail = async (line: string, answers: Record<string, string> = {}) => {
  screen = [];
  process.exitCode = undefined;
  const args = parseCliArgs(line.split(' '));
  refuseUnreadFlags(args);
  await mailCommand(loadConfig(), args, terminal(answers));
  const failed = process.exitCode === 1;
  process.exitCode = undefined;
  return { failed, screen: screen.join('\n') };
};

/** A mail from somebody whom the server vouched for, or didn't. */
const from = (who: string, results?: string): FakeMail => ({
  from: who,
  subject: 'Hello',
  headers: results === undefined ? [] : [['Authentication-Results', results]],
});
const vouched = 'dmarc.icloud.com; dmarc=pass header.from=example.com';
const at = ({ host, port }: MailAccount['imap']) => `${host.includes(':') ? `[${host}]` : host}:${port}`;
/** The owner names a server of their own. */
const ownServer = (more: Record<string, string> = {}) => ({
  'Your mail address: ': 'me@example.com',
  'Is it one of these?': '4',
  'The server that receives': at(server.account.imap),
  'The server that sends': at(server.account.smtp),
  'The name you sign in with': '',
  'Password: ': server.password,
  ...more,
});
const written = () => (existsSync(configPath()) ? readFileSync(configPath(), 'utf8') : '');
const savedPassword = () =>
  existsSync(mailPasswordPath()) ? readFileSync(mailPasswordPath(), 'utf8').split('\n')[0] : 'none';
const nothingSaved = () => {
  expect(existsSync(mailPasswordPath())).toBe(false);
  expect(written()).toBe('');
  expect(screen.join('\n')).not.toMatch(/Saved/);
};

beforeEach(async () => {
  server = await startMailServer();
  isTerminal = true;
  vi.spyOn(console, 'log').mockImplementation((line) => void screen.push(String(line)));
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
    screen.push(String(line).trimEnd());
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  beforeWriting = () => {};
  elsewhere.clear();
  await server.close();
  for (const path of [configPath(), mailPasswordPath()]) rmSync(path, { force: true });
  process.exitCode = undefined;
});

/** What the mail source has written, as it is after a while. */
function keepsMail(): void {
  const label = '{"writers":["unknown"],"holds":{}}';
  getDb().exec(`INSERT INTO inbox (source, external, kind, at, got, title, label)
    VALUES ('mail', 'in:a', 'mail.new', 1, 1, 'Hello', '${label}');
    INSERT OR REPLACE INTO sources (name, state, cursor, looked, changed) VALUES ('mail', 'ok', '{}', 1, 1)`);
  noteWritten([{ address: 'ana@example.com' }], 1);
  putStateRow('mail.labels', '{}', 1);
}
const keptMail = () =>
  getDb()
    .prepare(
      `SELECT external AS kept FROM inbox UNION ALL SELECT address FROM correspondents
       UNION ALL SELECT name FROM assistant_state WHERE name = 'mail.labels'
       UNION ALL SELECT name FROM sources WHERE cursor IS NOT NULL OR looked IS NOT NULL`,
    )
    .all()
    .map(({ kept }) => kept);

describe('quail mail setup', () => {
  it('keeps the mails of the same mailbox, and deletes those of another', async () => {
    await quail('mail setup', ownServer());
    keepsMail();
    expect((await quail('mail setup', ownServer())).failed).toBe(false);
    expect(keptMail()).toEqual(['in:a', 'ana@example.com', 'mail.labels', 'mail']);
    server.box.user = 'me.too@example.com';
    await quail('mail setup', ownServer({ 'Your mail address: ': 'me.too@example.com' }));
    expect(keptMail()).toEqual([]);
  });

  it('finds iCloud by the address, checks both ways, and saves', async () => {
    elsewhere.set('imap.mail.me.com', server.account.imap).set('smtp.mail.me.com', server.account.smtp);
    Object.assign(server.box, { user: 'me@icloud.com', password: 'abcdefghijklmnop' });
    const inbox = server.box.boxes[0];
    for (let i = 0; i < 1204; i++) inbox.add(from('ana@example.com', i < 1184 ? undefined : vouched));

    const { failed, screen } = await quail('mail setup', {
      'Your mail address: ': 'me@icloud.com',
      'App password: ': 'abcd efgh ijkl mnop',
    });
    expect(failed).toBe(false);
    expect(screen).toBe(
      [
        'Your mail address: me@icloud.com',
        'iCloud Mail. Quail reads at imap.mail.me.com and sends through smtp.mail.me.com.',
        'It needs an app-specific password, not your Apple password. Make one at account.apple.com, under Sign-In and Security.',
        'App password: •••••••••••••••••••',
        'Reading    works. 1,204 mails in the Inbox, and the server says at once when one comes.',
        'Sending    works. Nothing was sent.',
        'Senders    dmarc.icloud.com says who a mail is really from. It did in all of the newest 20.',
        'Saved. The password is in ~/.config/quail/mail-password, which only you can read.',
        'Quail can read and send mail as me@icloud.com.',
        "Quail doesn't read your mail yet. Turn on Mail on the Assistant page, or: quail config set sources.mail true",
      ].join('\n'),
    );
    expect(loadConfig().mail).toEqual({
      address: 'me@icloud.com',
      user: '',
      imap: 'imap.mail.me.com:993',
      smtp: 'smtp.mail.me.com:587',
      trust: 'dmarc.icloud.com',
    });
    expect(loadConfig().sources.mail).toBe(false);
    expect(readFileSync(mailPasswordPath(), 'utf8')).toBe(
      'abcdefghijklmnop\nme@icloud.com imap.mail.me.com:993 smtp.mail.me.com:587\n',
    );
    expect(statSync(mailPasswordPath()).mode & 0o777).toBe(0o600);
    expect(server.box.sent).toEqual([]);
    // Nothing marked, moved or opened to write.
    expect(server.box.asked.join('\n')).not.toMatch(/STORE|MOVE|COPY|EXPUNGE|APPEND|SELECT|BODY\[/);
  });

  it.each([
    ['me@gmail.com', 'Gmail', 'imap.gmail.com', 'smtp.gmail.com', 'myaccount.google.com/apppasswords'],
    ['me@GoogleMail.com', 'Gmail', 'imap.gmail.com', 'smtp.gmail.com', '2-Step Verification'],
    ['me@mac.com', 'iCloud Mail', 'imap.mail.me.com', 'smtp.mail.me.com', 'account.apple.com'],
    ['me@fastmail.fm', 'Fastmail', 'imap.fastmail.com', 'smtp.fastmail.com', 'Privacy & Security'],
  ])('knows %s', async (address, name, imap, smtp, password) => {
    const { screen } = await quail('mail setup', { 'Your mail address: ': address, 'App password: ': 'Ctrl-C' });
    expect(screen).toContain(`${name}. Quail reads at ${imap} and sends through ${smtp}.`);
    expect(screen).toContain(password);
    expect(screen).toMatch(/✗ Cancelled. Nothing was saved.$/);
    nothingSaved();
  });

  it('asks which provider keeps another domain, and takes its servers', async () => {
    const { screen } = await quail('mail setup', {
      'Your mail address: ': 'me@example.com',
      'Is it one of these? 1 Gmail  2 iCloud  3 Fastmail  4 another: ': '1',
      'App password: ': 'Ctrl-C',
    });
    expect(screen).toContain('Gmail. Quail reads at imap.gmail.com and sends through smtp.gmail.com.');
  });

  it('asks for both servers of another, and saves those', async () => {
    const { failed, screen } = await quail('mail setup', ownServer());
    expect(failed).toBe(false);
    expect(screen).toContain('Quail can read and send mail as me@example.com.');
    expect(loadConfig().mail).toMatchObject({
      imap: at(server.account.imap),
      smtp: at(server.account.smtp),
      trust: '',
    });
  });

  it('asks again for a server that is none', async () => {
    const typed = ['a b', 'http://mail.example.com/', at(server.account.imap)];
    const answers = terminal(ownServer());
    const ask = answers.ask;
    answers.ask = async (question) =>
      question.startsWith('The server that receives') ? (typed.shift() ?? '') : ask(question);
    await mailCommand(loadConfig(), parseCliArgs(['mail', 'setup']), answers);
    expect(screen.filter((l) => l.startsWith('That is not a server, such as mail.example.com'))).toHaveLength(2);
    expect(loadConfig().mail.imap).toBe(at(server.account.imap));
  });

  it('keeps a space in the password of a server that is nobody quail knows', async () => {
    server.box.password = 'two words';
    expect((await quail('mail setup', ownServer({ 'Password: ': 'two words' }))).failed).toBe(false);
    expect(savedPassword()).toBe('two words');
  });

  it('signs in with the part before the @ where the address is refused, and remembers that', async () => {
    server.box.user = 'me';
    expect((await quail('mail setup', ownServer())).failed).toBe(false);
    expect(loadConfig().mail.user).toBe('me');
    expect((await quail('mail test')).failed).toBe(false);
  });

  it('does so where only reading wants the short name', async () => {
    server.box.user = 'me';
    server.box.toSend = { user: 'me@example.com' };
    expect((await quail('mail setup', ownServer())).failed).toBe(false);
    expect(loadConfig().mail.user).toBe('me');
  });

  it('saves the short name where sending takes no other and reading takes both', async () => {
    server.box.aliases.push('me');
    server.box.toSend = { user: 'me' };
    expect((await quail('mail setup', ownServer())).failed).toBe(false);
    expect(loadConfig().mail.user).toBe('me');
    server.box.askedToSend.length = 0;
    expect((await quail('mail test')).failed).toBe(false);
    // The first name is taken: a server bans who is refused too often.
    expect(server.box.askedToSend.filter((c) => c.startsWith('AUTH'))).toHaveLength(1);
  });

  it('works too where each of the two servers wants another name', async () => {
    server.box.toSend = { user: 'me' };
    expect((await quail('mail setup', ownServer())).failed).toBe(false);
    expect(loadConfig().mail.user).toBe('');
    expect((await quail('mail test')).failed).toBe(false);
  });

  it('uses the name the owner gives, and no other', async () => {
    server.box.user = 'me';
    expect((await quail('mail setup', ownServer({ 'The name you sign in with': 'someone' }))).failed).toBe(true);
    nothingSaved();
    server.box.user = 'someone';
    expect((await quail('mail setup', ownServer({ 'The name you sign in with': 'someone' }))).failed).toBe(false);
    expect(loadConfig().mail.user).toBe('someone');
  });

  it('takes no password from a script, and none on its command line', async () => {
    isTerminal = false;
    expect(await quail('mail setup')).toEqual({
      failed: true,
      screen: "✗ Type this in a terminal yourself: quail doesn't take a password from a script.",
    });
    isTerminal = true;
    for (const line of ['mail setup hunter2', 'mail', 'mail forget']) {
      const { failed, screen } = await quail(line);
      expect(failed).toBe(true);
      expect(screen).toBe('✗ Usage: quail mail setup | quail mail test [--send] | quail mail remove');
    }
    expect(server.box.asked).toEqual([]);
  });

  it('replaces the account that was there', async () => {
    await quail('mail setup', ownServer());
    const second = await startMailServer();
    second.box.password = 'another';
    const servers = {
      'The server that receives': at(second.account.imap),
      'The server that sends': at(second.account.smtp),
    };
    await quail('mail setup', ownServer({ ...servers, 'Password: ': 'another' }));
    expect(loadConfig().mail.imap).toBe(at(second.account.imap));
    expect(savedPassword()).toBe('another');
    await second.close();
  });

  it('has the password of one account at no moment beside the servers of another', async () => {
    await quail('mail setup', ownServer());
    const second = await startMailServer();
    second.box.password = 'another';
    const leftOver = join(dirname(mailPasswordPath()), '.mail-password.123.abcd.tmp');
    writeFileSync(leftOver, server.password);
    const seen: string[] = [];
    const look = () =>
      seen.push(`${loadConfig().mail.imap === at(second.account.imap) ? 'second' : 'first'}: ${savedPassword()}`);
    beforeWriting = look;
    const servers = {
      'The server that receives': at(second.account.imap),
      'The server that sends': at(second.account.smtp),
    };
    await quail('mail setup', ownServer({ ...servers, 'Password: ': 'another' }));
    look();
    expect(seen).toEqual(['first: none', 'second: none', 'second: another']);
    expect(existsSync(leftOver)).toBe(false);
    await second.close();
  });
});

describe('what a refusal says, and that it saves nothing', () => {
  const setUp = (more: Record<string, string> = {}) => quail('mail setup', ownServer(more));
  const says = async (sentence: string, more?: Record<string, string>) => {
    const { failed, screen } = await setUp(more);
    expect(failed).toBe(true);
    expect(screen.split('\n').at(-1)).toBe(`✗ ${sentence}`);
    nothingSaved();
  };
  const REFUSED =
    'The server refused the password. Gmail and iCloud want an app password, not the one you sign in with.';

  it('the password, for reading', () => says(REFUSED, { 'Password: ': 'wrong' }));

  it('the password, for sending alone', async () => {
    server.box.toSend = { password: 'another' };
    await says(REFUSED);
    expect(screen.join('\n')).toMatch(/^Reading {4}works\./m);
  });

  it('a server that is busy says nothing about the password', async () => {
    server.box.noEntry = '[UNAVAILABLE] Try later';
    const where = at(server.account.imap);
    await says(`Quail couldn't reach ${where}. Check the server and your connection, then run this again.`, {
      'Password: ': 'wrong',
    });
    // Nor is it asked again under the shorter name.
    expect(server.box.asked.filter((c) => c.startsWith('LOGIN'))).toHaveLength(1);
  });

  it('a name that is not there', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((host: string, ...rest: unknown[]) => {
      const done = rest.at(-1) as (e: Error) => void;
      done(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host }));
    }) as unknown as typeof dns.lookup);
    await says('There is no server called imap.exmaple.com. Check the address.', {
      'The server that receives': 'imap.exmaple.com',
    });
    expect(lookup).toHaveBeenCalled();
  });

  it('no encryption, before the password is given', async () => {
    const { port } = server.account.imap;
    await says("::ffff:127.0.0.1 offers no encrypted connection, so quail doesn't sign in there.", {
      'The server that receives': `[::ffff:127.0.0.1]:${port}`,
    });
    expect(server.box.asked.join('\n')).not.toMatch(/LOGIN/);
  });

  it.each([
    '[ALERT] Your account is not enabled for IMAP use. Please visit your Gmail settings page and enable it. (Failure)',
    'IMAP access is disabled for this account',
  ])('IMAP is off: %s', async (words) => {
    server.box.noEntry = words;
    await says('The server says IMAP is off. Turn it on in the settings of your mail account, then run this again.', {
      'Password: ': 'wrong',
    });
  });

  it('nobody there', async () => {
    const away = await startMailServer();
    await away.close();
    const where = at(away.account.smtp);
    await says(`Quail couldn't reach ${where}. Check the server and your connection, then run this again.`, {
      'The server that sends': where,
    });
  });

  it('no address, no password, no servers', async () => {
    const signal = new AbortController().signal;
    const tries: [string, string, string][] = [
      ['me', 'x', 'That is not a mail address, such as me@example.com.'],
      ['me@example.com', 'x', "Quail doesn't know the mail servers of example.com. Give both, as host:port."],
      ['me@gmail.com', '   ', 'That is no password.'],
      ['me@gmail.com', 'a\0b', 'That is no password.'],
    ];
    for (const [address, password, text] of tries)
      expect(await setUpMail({ address, password, signal })).toEqual({ ok: false, text });
    nothingSaved();
  });

  it('stops when it takes too long', async () => {
    const stopped = { ...server.account, password: server.password, user: undefined, signal: AbortSignal.abort() };
    expect(await setUpMail(stopped)).toEqual({
      ok: false,
      text: 'Quail stopped before the mail servers had answered.',
    });
    expect(server.box.asked).toEqual([]);

    const silent = createServer(() => {}); // Takes the call and says nothing.
    await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
    const { port } = silent.address() as { port: number };
    const started = Date.now();
    const signal = AbortSignal.timeout(100);
    const imap = { host: '127.0.0.1', port };
    expect(await setUpMail({ ...stopped, imap, signal })).toMatchObject({
      ok: false,
      text: expect.stringMatching(/^Quail stopped/),
    });
    expect(Date.now() - started).toBeLessThan(5000);
    silent.close();
    nothingSaved();
  });

  it('a password that cannot be written: the account before stays, with its password', async () => {
    const { password, account } = server;
    const again = (address: string) =>
      setUpMail({ ...account, address, user: 'me@example.com', password, signal: new AbortController().signal });
    let isFull = true;
    beforeWriting = (path) => {
      if (isFull && path === mailPasswordPath()) {
        isFull = false;
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
    };
    expect((await again('me@example.com')).text).toMatch(
      /quail\/mail-password: .*no space left.* Nothing was saved\.$/,
    );
    nothingSaved();

    expect(await again('me@example.com')).toMatchObject({ ok: true });
    const before = written();
    isFull = true;
    expect(await again('other@example.com')).toMatchObject({ ok: false });
    expect(written()).toBe(before);
    expect(savedPassword()).toBe(password);
  });

  it('a password before that cannot be read stops no setup', async () => {
    const setUpAgain = () => quail('mail setup', ownServer());
    await setUpAgain();
    chmodSync(mailPasswordPath(), 0);
    expect((await quail('mail test')).screen).toBe(
      "✗ Quail can't read the password of your mail (EACCES). Run quail mail setup.",
    );
    expect((await setUpAgain()).failed).toBe(false);
    expect((await quail('mail test')).failed).toBe(false);
  });

  it('names the file that is in the way: the one of the password too', async () => {
    mkdirSync(mailPasswordPath(), { recursive: true });
    try {
      const { failed, screen } = await setUp();
      expect(failed).toBe(true);
      expect(screen).toMatch(/✗ Couldn't save ~\/\.config\/quail\/mail-password: .* Nothing was saved\.$/);
      expect(written()).toBe('');
    } finally {
      rmSync(mailPasswordPath(), { recursive: true });
    }
  });

  it('settings that cannot be written: the password goes too, or the one before comes back', async () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), '[mail\n');
    const { password, account } = server;
    const again = () => setUpMail({ ...account, user: undefined, password, signal: new AbortController().signal });
    const broken = await again();
    expect(broken).toMatchObject({ ok: false, text: expect.stringMatching(/config\.toml.*Nothing was saved\.$/s) });
    expect(existsSync(mailPasswordPath())).toBe(false);
    expect(written()).toBe('[mail\n');

    // A folder in its place can be read by nobody and replaced by nobody.
    rmSync(configPath());
    writeFileSync(mailPasswordPath(), 'before\n');
    const linked = join(dirname(configPath()), 'locked');
    mkdirSync(linked);
    writeFileSync(join(linked, 'config.toml'), '');
    symlinkSync(join(linked, 'config.toml'), configPath());
    chmodSync(linked, 0o500);
    try {
      expect((await again()).text).toBe(
        "Couldn't save ~/.config/quail/config.toml: quail is not allowed to write there. Nothing was saved.",
      );
      expect(readFileSync(mailPasswordPath(), 'utf8')).toBe('before\n');
    } finally {
      chmodSync(linked, 0o700);
      rmSync(linked, { recursive: true });
    }
  });
});

describe('who vouches for a sender', () => {
  const results = (...values: string[]) => values.map((v) => `Authentication-Results: ${v}\r\n`).join('');
  const twenty = (one: (i: number) => string) => Array.from({ length: 20 }, (_, i) => one(i));
  const icloud = results(
    'bimi.icloud.com; bimi=skipped',
    'dmarc.icloud.com; dmarc=pass header.from=example.com',
    'spf.icloud.com; spf=pass',
  );

  it.each<[string, string[], string]>([
    ['the one with a word on DMARC in every mail', twenty(() => icloud), 'dmarc.icloud.com'],
    [
      'what names share that differ in front',
      twenty((i) => results(`mx${i}.messagingengine.com; dkim=pass; dmarc=none`)),
      'messagingengine.com',
    ],
    [
      'a folded header',
      twenty(() => 'Authentication-Results: mx.google.com;\r\n  spf=pass;\r\n\tdmarc=fail (p=NONE)\r\n'),
      'mx.google.com',
    ],
    ['nobody, when one mail is without', twenty((i) => (i === 7 ? '' : icloud)), ''],
    ['nobody, when there are too few', twenty(() => icloud).slice(0, 4), ''],
    ['nobody, when there is no mail', [], ''],
    [
      'nobody, for two servers of one country',
      twenty((i) => results(`mx.${i % 2 ? 'a' : 'b'}.example; dmarc=pass`)),
      '',
    ],
    ['nobody, for a name of one part', twenty(() => results('mail; dmarc=pass')), ''],
    ['nobody, for names that share one part', twenty((i) => results(`a${i}.com; dmarc=pass`)), ''],
    ['nobody, for a word in a comment', twenty(() => results('a.example; spf=pass (x; dmarc=pass)')), ''],
    ['nobody, for a word in quotes', twenty(() => results('a.example; spf=pass reason="x; dmarc=pass"')), ''],
    [
      'nobody, for a header of another name',
      twenty(() => 'ARC-Authentication-Results: i=1; a.example; dmarc=pass\r\n'),
      '',
    ],
    [
      'the name on top, not the one a sender put below it',
      twenty(() => results('mine.example; dmarc=fail', 'evil.example; dmarc=pass')),
      'mine.example',
    ],
  ])('is %s', (_, mails, name) => {
    expect(trustedName(mails)).toBe(name);
  });

  it("leaves the owner's own mails out, and says so when the server doesn't always tell", async () => {
    for (let i = 0; i < 6; i++) server.box.arrives(from('ana@example.org', vouched));
    for (let i = 0; i < 6; i++) server.box.arrives(from('Me <ME@example.com>'));
    const { screen } = await quail('mail setup', ownServer());
    expect(screen).toContain(
      'Senders    dmarc.icloud.com says who a mail is really from. It did in all of the newest 6.',
    );
    expect(loadConfig().mail.trust).toBe('dmarc.icloud.com');

    server.box.arrives(from('bo@example.org'));
    const again = await quail('mail setup', ownServer());
    expect(again.screen).toContain(
      "Senders    Your server doesn't always say who a mail is really from. Quail treats every sender as unproven: it can't answer anybody by itself, and mail doesn't interrupt you.",
    );
    expect(loadConfig().mail.trust).toBe('');
  });

  it('says that it is too early to tell', async () => {
    server.box.arrives(from('ana@example.org', vouched));
    server.box.capabilities = server.box.capabilities.filter((c) => c !== 'IDLE');
    const { screen } = await quail('mail setup', ownServer());
    expect(screen).toContain('Senders    There are too few mails yet to see whether your server says who one is from.');
    expect(screen).toContain(
      "Reading    works. 1 mail in the Inbox. The server doesn't say when one comes, so quail looks every 2 minutes.",
    );
  });
});

describe('quail mail test', () => {
  it('runs the three lines again and saves nothing', async () => {
    await quail('mail setup', ownServer());
    const before = written();
    for (let i = 0; i < 5; i++) server.box.arrives(from('ana@example.org', vouched));
    const { failed, screen } = await quail('mail test');
    expect(failed).toBe(false);
    expect(screen).toBe(
      [
        'Reading    works. 5 mails in the Inbox, and the server says at once when one comes.',
        'Sending    works. Nothing was sent.',
        'Senders    dmarc.icloud.com says who a mail is really from. It did in all of the newest 5.',
        'That is new. Run quail mail setup again, and quail goes by it.',
        'Quail can read and send mail as me@example.com.',
      ].join('\n'),
    );
    expect(written()).toBe(before);
    expect(server.box.sent).toEqual([]);
  });

  it.each<[string, (i: number) => string | undefined, number, string]>([
    [
      'one mail is without the word of the server',
      (i) => (i ? vouched : undefined),
      6,
      "Your server doesn't always say who a mail is really from.",
    ],
    ['few are left', () => vouched, 2, 'There are too few mails yet to see whether your server says who one is from.'],
    [
      'another server says it now',
      () => 'mx.example.net; dmarc=pass',
      5,
      'mx.example.net says who a mail is really from. It did in all of the newest 5.',
    ],
  ])('says whom quail still believes about senders when %s', async (_, results, count, says) => {
    for (let i = 0; i < 6; i++) server.box.arrives(from('ana@example.org', vouched));
    await quail('mail setup', ownServer());
    server.box.boxes[0].mails = [];
    for (let i = 0; i < count; i++) server.box.arrives(from('ana@example.org', results(i)));
    const { failed, screen } = await quail('mail test');
    expect(failed).toBe(false);
    expect(screen.split('\n').slice(2)).toEqual([
      `Senders    ${says}`,
      'Quail still believes dmarc.icloud.com about who a mail is from. Run quail mail setup again to change that.',
      'Quail can read and send mail as me@example.com.',
    ]);
    expect(loadConfig().mail.trust).toBe('dmarc.icloud.com');
  });

  it('finds nothing new in a name that the saved one covers', async () => {
    const vouchedAt = (i: number) => `mx${i}.messagingengine.com; dmarc=pass`;
    for (let i = 0; i < 6; i++) server.box.arrives(from('ana@example.org', vouchedAt(i)));
    await quail('mail setup', ownServer());
    expect(loadConfig().mail.trust).toBe('messagingengine.com');
    server.box.boxes[0].mails = [];
    for (let i = 0; i < 6; i++) server.box.arrives(from('ana@example.org', vouchedAt(3)));
    expect((await quail('mail test')).screen.split('\n').slice(2)).toEqual([
      'Senders    mx3.messagingengine.com says who a mail is really from. It did in all of the newest 6.',
      'Quail can read and send mail as me@example.com.',
    ]);
  });

  it('says what is missing', async () => {
    expect((await quail('mail test')).screen).toBe('✗ No mail account is set up. Run quail mail setup.');
    await quail('mail setup', ownServer());
    rmSync(mailPasswordPath());
    const { failed, screen } = await quail('mail test');
    expect(failed).toBe(true);
    expect(screen).toBe('✗ Quail has no password for your mail. Run quail mail setup.');
  });

  it('sends the owner a mail with --send, after a yes', async () => {
    await quail('mail setup', ownServer());
    const question = 'Send a mail to me@example.com, from you? [y/N] ';
    for (const no of ['', 'n', 'yellow']) {
      expect((await quail('mail test --send', { [question]: no })).screen).toMatch(/Nothing was sent\.$/);
      expect(server.box.sent).toEqual([]);
    }
    const cancelled = await quail('mail test --send', { [question]: 'Ctrl-C' });
    expect(cancelled.failed).toBe(true);
    expect(cancelled.screen).toMatch(/✗ Cancelled\. Nothing was sent\.$/);
    expect(server.box.sent).toEqual([]);
    const { screen } = await quail('mail test --send', { [question]: 'y' });
    expect(screen).toMatch(/Sent to me@example\.com\. Look in your Inbox\.$/);
    expect(server.box.sent.map((s) => s.to)).toEqual([['me@example.com']]);
    isTerminal = false;
    expect((await quail('mail test --send')).failed).toBe(true);
    expect(server.box.sent).toHaveLength(1);
    expect(() => refuseUnreadFlags(parseCliArgs(['mail', 'setup', '--send']))).toThrow(/quail mail test does/);
  });
});

describe('quail mail remove', () => {
  it('leaves nothing behind, and says where the password still lives', async () => {
    const own = '# mine\nmaxSteps = 60\n\n[sources]\ncalendar = true\nmail = true\n';
    elsewhere.set('imap.mail.me.com', server.account.imap).set('smtp.mail.me.com', server.account.smtp);
    server.box.user = 'me@icloud.com';
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), own);
    await quail('mail setup', { 'Your mail address: ': 'me@icloud.com', 'App password: ': server.password });
    expect(loadConfig().mail.address).toBe('me@icloud.com');
    // What a crash in the middle of writing the password would leave.
    const leftOver = join(dirname(mailPasswordPath()), '.mail-password.123.abcd.tmp');
    writeFileSync(leftOver, server.password);

    const { failed, screen } = await quail('mail remove');
    expect(failed).toBe(false);
    expect(screen).toBe('Removed. The app password still works until you delete it at account.apple.com.');
    expect(existsSync(mailPasswordPath())).toBe(false);
    expect(existsSync(leftOver)).toBe(false);
    expect(loadConfig().mail).toEqual(DEFAULTS.mail);
    expect(loadConfig().sources).toEqual({ calendar: true, reminders: false, mail: false });
    expect(written()).toBe(own.replace('mail = true\n', ''));
  });

  it.each([
    ['there were none', '', '', ''],
    [
      'more came after it',
      'maxSteps = 60\n',
      '\n[sources]\nmail = true\ncalendar = true\n',
      '\n[sources]\ncalendar = true\n',
    ],
    [
      'the owner wrote something under it',
      'maxSteps = 60\n',
      '# Ask Bo about the port.\n',
      '\n[mail]\n# Ask Bo about the port.\n',
    ],
    ['the owner wrote something beside its name', 'maxSteps = 60\n\n[mail] # Ask Bo.\n', '', ''],
  ])('leaves the settings as they were: %s', async (_, before, added, after) => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), before);
    await quail('mail setup', ownServer());
    writeFileSync(configPath(), written() + added);
    expect((await quail('mail remove')).failed).toBe(false);
    expect(written()).toBe(before + after);
  });

  it('deletes the mails quail kept, and says so when it can’t', async () => {
    await quail('mail setup', ownServer());
    keepsMail();
    await quail('mail remove');
    expect(keptMail()).toEqual([]);

    vi.stubEnv('QUAIL_DB', dirname(configPath())); // A folder is no database.
    closeDb();
    await quail('mail setup', ownServer());
    const { failed, screen } = await quail('mail remove');
    vi.unstubAllEnvs();
    closeDb();
    expect(failed).toBe(true);
    expect(screen).toMatch(/^✗ The password is deleted\. .+/);
  });

  it('deletes the password behind a link too', async () => {
    const real = join(dirname(mailPasswordPath()), 'elsewhere');
    mkdirSync(dirname(real), { recursive: true });
    writeFileSync(real, 'secret\n');
    symlinkSync(real, mailPasswordPath());
    expect((await quail('mail remove')).screen).toBe(
      'Removed. The password still works at your mail provider, until you change it there.',
    );
    expect(existsSync(real)).toBe(false);
  });

  it('says when there was nothing, and when the settings are in the way', async () => {
    expect(await quail('mail remove')).toEqual({ failed: false, screen: 'No mail account was set up.' });
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), 'mail = { address = "me@example.com" }\n');
    writeFileSync(mailPasswordPath(), 'secret\n');
    const { failed, screen } = await quail('mail remove');
    expect(failed).toBe(true);
    expect(screen).toMatch(/^✗ The password is deleted\. .*take out \[mail\] address by hand/);
    expect(existsSync(mailPasswordPath())).toBe(false);
  });
});

it('is one of the commands of quail', () => {
  expect(commandFor('mail')).toBe(mailCommand);
});

it('loads the two mail packages when mail is used, not each time quail starts', async () => {
  // As scripts/build.mjs does. In one bundle a static import is loaded at once, also in a file that is itself loaded late.
  const { metafile } = await build({
    entryPoints: [join(__dirname, '..', 'src', 'cli.tsx')],
    outfile: 'app.js',
    write: false,
    metafile: true,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    jsx: 'automatic',
    logLevel: 'error',
  });
  const loaded = Object.values(metafile.outputs).flatMap((o) => o.imports);
  const ofMail = loaded.filter(({ path }) => /^(?:imapflow|nodemailer)\b/.test(path));
  expect([...new Set(ofMail.map(({ path, kind }) => `${path}: ${kind}`))].sort()).toEqual([
    'imapflow: dynamic-import',
    'nodemailer/lib/mail-composer: dynamic-import',
    'nodemailer/lib/smtp-connection: dynamic-import',
  ]);
}, 60_000);

it('knows each domain once, and every provider has an encrypted way in', () => {
  const domains = PROVIDERS.flatMap((p) => p.domains);
  expect(new Set(domains).size).toBe(domains.length);
  expect(providerOf('me@notgmail.com')).toBeUndefined();
  for (const p of PROVIDERS) {
    expect(p.imap.port).toBe(993);
    expect([465, 587]).toContain(p.smtp.port);
    expect(p.password).toMatch(/^It needs an app(?:-specific)? password, not your .* Make one at .*\.$/);
  }
});
