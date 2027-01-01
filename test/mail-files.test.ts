import type * as ChildProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type * as Fs from 'node:fs';
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalFor } from '../src/agent/approval';
import { askForEffect } from '../src/agent/background';
import type { EffectDraft, EffectRow, FileShown } from '../src/autonomy/effect';
import { NotDone } from '../src/autonomy/effect';
import { checkEpochOnce } from '../src/autonomy/epoch';
import { FILE_TEXT, join as joined, OWNER_SAID, UNLABELLED } from '../src/autonomy/label';
import { performerOf } from '../src/autonomy/perform';
import { runEffect, settleUnfinished } from '../src/autonomy/run';
import { askTool } from '../src/autonomy/savedcall';
import { readConfig } from '../src/config';
import { knownTools } from '../src/config/namedtools';
import { hostText, type MailAccount, passwordText } from '../src/mail/account';
import { bytesOf, filesFor, MOST_BYTES, MOST_FILES } from '../src/mail/files';
import { type OutgoingMail, openOutbox } from '../src/mail/send';
import { configPath, mailPasswordPath } from '../src/paths';
import { writePrivateFile } from '../src/privatefs';
import { proposeRow, readEffect, startRunning } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { assistantTool } from '../src/tools/assistant/assistant';
import { DRAFT_ASKS, mailTool, whyPrivate } from '../src/tools/assistant/mail';
import { parseArgs, type ToolContext, type ToolDef } from '../src/tools/registry';
import { ApprovalCard } from '../web/src/views/ApprovalCard';
import { Shown } from '../web/src/views/assistant/Cards';
import { startMailServer } from './fakes/mail-server';
import { realTempDir, stubHome, toolCtx } from './helpers';

/**
 * Files that go with a mail of quail's (mail.sendFiles). One promise is tested from every side: no byte leaves but those
 * whose card the owner said yes to, and no mail with a file goes unasked.
 */

vi.mock('node:child_process', async (original) => {
  const own = await original<typeof ChildProcess>();
  const spawn = (file: string, ...rest: unknown[]) =>
    file === '/usr/bin/caffeinate'
      ? (Object.assign(new EventEmitter(), { kill: () => true, unref: () => {} }) as never)
      : (own.spawn as (...a: unknown[]) => unknown)(file, ...rest);
  return { ...own, spawn };
});

/** What another program does just before quail's next open, or next read, of a file that goes with a mail. */
const meanwhile: { open?: () => void; read?: () => void } = {};
vi.mock('node:fs', async (original) => {
  const own = await original<typeof Fs>();
  const after = (which: 'open' | 'read') => {
    const happens = meanwhile[which];
    meanwhile[which] = undefined;
    happens?.();
  };
  const openSync = (...a: Parameters<typeof own.openSync>) => {
    after('open');
    return own.openSync(...a);
  };
  const readSync = (...a: unknown[]) => {
    after('read');
    return (own.readSync as (...a: unknown[]) => number)(...a);
  };
  return { ...own, openSync, readSync };
});

const DANA = 'dana@example.com';
const sha = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
const WORDS = '%PDF-1.7\nThe rent is 900 a month.\n';
const OTHER_WORDS = WORDS.replace('900', '100');

let dir: string;
let home: string;
let contracts: string;
let contract: string;

beforeEach(() => {
  dir = realTempDir('mail-files');
  home = join(dir, 'home');
  stubHome(home);
  vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(dir, 'state'));
  contracts = join(home, 'Documents', 'Contracts');
  mkdirSync(contracts, { recursive: true });
  contract = join(contracts, 'Contract Dana.pdf');
  writeFileSync(contract, WORDS);
});
afterEach(() => {
  meanwhile.open = undefined;
  meanwhile.read = undefined;
  closeDb();
  vi.unstubAllEnvs();
});

const put = (name: string, content: string | Uint8Array): string => {
  const path = join(contracts, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
};
const shownOf = (...paths: string[]): FileShown[] => {
  const files = filesFor(paths, () => undefined);
  if ('problem' in files) throw new Error(files.problem);
  return files;
};
const problemOf = (...paths: string[]): string | undefined => {
  const files = filesFor(paths, whyPrivate);
  return 'problem' in files ? files.problem : undefined;
};

/** Puts a link in the place of a file or a folder, to the same one somewhere else. */
function swapForLink(path: string): void {
  renameSync(path, join(home, 'moved'));
  symlinkSync(join(home, 'moved'), path);
}

describe('what the card says of a file', () => {
  it('has its name, real place, size and the hash of its bytes, and how a text begins', () => {
    const text = 'Dear Dana,\nhere it is.';
    const notes = put('notes.txt', text);
    expect(shownOf(contract, notes)).toEqual([
      { name: 'Contract Dana.pdf', path: contract, size: WORDS.length, sha256: sha(WORDS), start: WORDS },
      { name: 'notes.txt', path: notes, size: text.length, sha256: sha(text), start: text },
    ]);
  });

  it('shows at most 1,000 characters, also where a letter is cut in two, and none of a file that is no text', () => {
    const long = put('long.txt', `a${'å'.repeat(5000)}`); // byte 4,000 is the first half of an å
    expect(shownOf(long)[0].start).toBe(`a${'å'.repeat(999)}`);
    const wide = put('wide.txt', `a${'字'.repeat(1500)}`); // here the cut is what ends it in the middle of a letter
    expect(shownOf(wide)[0].start).toBe(`a${'字'.repeat(999)}`);
    const emoji = shownOf(put('emoji.txt', `a${'😀'.repeat(1500)}`))[0].start ?? '';
    expect(emoji).toBe(`a${'😀'.repeat(999)}`);
    expect(shownOf(put('a.bin', Buffer.from([65, 0, 66])))[0]).not.toHaveProperty('start');
    expect(shownOf(put('b.bin', Buffer.from([0xff, 0xfe, 65])))[0]).not.toHaveProperty('start');
  });

  it('is of the file a link leads to, under its own name and not the link’s', () => {
    symlinkSync(contract, join(contracts, 'holiday.jpg'));
    expect(shownOf(join(contracts, 'holiday.jpg'))[0]).toMatchObject({ name: 'Contract Dana.pdf', path: contract });
    symlinkSync(contracts, join(home, 'shortcut'));
    expect(shownOf(join(home, 'shortcut', 'Contract Dana.pdf'))[0].path).toBe(contract);
    expect(shownOf('~/Documents/Contracts/Contract Dana.pdf')[0].path).toBe(contract);
  });

  it('shows a file once, in whatever spelling a call names it, and no blank one', () => {
    const link = join(contracts, 'again.pdf');
    symlinkSync(contract, link);
    expect(shownOf(contract, link, `${contracts}/../Contracts/Contract Dana.pdf`, ' ', '')).toHaveLength(1);
    expect(shownOf()).toEqual([]);
  });
});

describe('the file on the page', () => {
  const drawn = (): string[] => {
    const shown = { title: 'Send a mail with a file', rows: [], body: 'Here it is.', files: shownOf(contract) };
    const block = {
      ...{ id: 't:1', kind: 'approval' as const, turnId: 't', decisionId: 'd1', tool: 'mail', label: 'send' },
      ...{ risk: 'write' as const, choices: ['yes' as const, 'no' as const], shown },
    };
    return [
      createElement(ApprovalCard, { block, onAnswer: async () => true, autoFocus: false }),
      createElement(Shown, { shown, opened: true, onOpen: () => {} }),
    ].map((card) => renderToStaticMarkup(card));
  };
  afterEach(() => vi.unstubAllGlobals());

  it('has its name, its size and its folder, and can be shown in Finder in the app alone', () => {
    for (const html of drawn()) {
      expect(html).toContain(`Contract Dana.pdf, 1 KB, in ${contracts}`);
      expect(html).not.toContain('Show in Finder');
    }
    vi.stubGlobal('quailDesktop', { reveal: () => {} });
    for (const html of drawn()) expect(html).toMatch(/<button[^>]*>.*Show in Finder/);
  });
});

const HIDDEN = 'A file has characters in its name that do not show.';

describe('a file quail does not send', () => {
  it.each<[string, () => string[], string | RegExp]>([
    [
      'eleven files',
      () => Array.from({ length: MOST_FILES + 1 }, (_, i) => put(`${i}.txt`, `${i}`)),
      'That is 11 files. Send at most 10.',
    ],
    [
      'one that isn’t there',
      () => [join(contracts, 'no.pdf')],
      /^There is no file ".*no\.pdf" that quail can read\. Give its whole path\.$/,
    ],
    ['a path that isn’t whole', () => ['Contract Dana.pdf'], /^There is no file "Contract Dana\.pdf" that quail can/],
    ['a folder', () => [contracts], /^".*Contracts" is a folder\. Name the files in it\.$/],
    ['a device', () => ['/dev/zero'], /is a device, not a regular file, so quail doesn't send it\.$/],
    ['a name that reads backwards', () => [put('fdp\u202egpj.exe', 'x')], HIDDEN],
    ['a name of two lines', () => [put('a.pdf\nBcc: eve@evil.example', 'x')], HIDDEN],
    ['a name with a character nobody sees', () => [put('a\u200b.pdf', 'x')], HIDDEN],
    ['a folder with such a name', () => [put('x\u202ey/a.pdf', 'x')], HIDDEN],
    [
      'a name that a mail program may read as another',
      () => [put('=?utf-8?B?YS5leGU=?=.pdf', 'x')],
      /^".*=\?utf-8.*" has "=\?" in its name, which some mail programs would show as another name\. Rename it first\.$/,
    ],
  ])('refuses %s', (_, paths, said) => {
    expect(problemOf(...paths())).toEqual(typeof said === 'string' ? said : expect.stringMatching(said));
  });

  it('refuses a pipe without waiting for it, and a socket', async () => {
    const pipe = join(contracts, 'pipe.pdf');
    execFileSync('mkfifo', [pipe]);
    expect(problemOf(pipe)).toMatch(/is a named pipe, not a regular file/);
    const server = createServer();
    await new Promise<void>((ok) => server.listen(join(dir, 's'), ok));
    expect(problemOf(join(dir, 's'))).toMatch(/is a socket, not a regular file/);
    await new Promise((ok) => server.close(ok));
  });

  it('refuses a private place by its path, in another case, through a link, and by a second name of its file', () => {
    const key = join(home, '.ssh', 'id_test');
    mkdirSync(dirname(key), { recursive: true });
    writeFileSync(key, 'not a key');
    const no = /\.ssh.*, so quail doesn't send it\.$/i;
    expect(problemOf(key)).toMatch(no);
    if (process.platform === 'darwin') expect(problemOf(join(home, '.SSH', 'ID_TEST'))).toMatch(no);
    symlinkSync(key, join(contracts, 'plan.pdf'));
    expect(problemOf(join(contracts, 'plan.pdf'))).toMatch(no);
    symlinkSync(dirname(key), join(contracts, 'plans'));
    expect(problemOf(join(contracts, 'plans', 'id_test'))).toMatch(no);
    linkSync(key, join(contracts, 'hard.pdf'));
    expect(problemOf(join(contracts, 'hard.pdf'))).toMatch(/has a second name on this disk.*Make a copy/);
  });

  it('refuses quail’s own database, and files that hold logins wherever they are', () => {
    getDb();
    expect(problemOf(join(dir, 'quail.db'))).toMatch(/so quail doesn't send it\.$/);
    for (const name of ['.env', '.env.local', '.netrc', 'credentials.json'])
      expect(problemOf(put(name, 'TOKEN=x')), name).toMatch(/so quail doesn't send it\.$/);
    expect(problemOf(put('environment.txt', 'x'))).toBeUndefined();
  });

  it('refuses files over the limit together, and takes them just at it', () => {
    const half = Buffer.alloc(MOST_BYTES / 2, 1);
    const [a, b] = [put('a.bin', half), put('b.bin', half)];
    expect(shownOf(a, b).map((f) => f.size)).toEqual([half.length, half.length]);
    appendFileSync(b, 'x');
    expect(problemOf(a, b)).toBe('These files are over 18 MB together, which many mail servers refuse.');
  });
});

describe('the bytes of a file, when its mail goes', () => {
  const failure = (f: FileShown): string => {
    let bytes: Buffer;
    try {
      bytes = bytesOf(f);
    } catch (e) {
      expect(e).toBeInstanceOf(NotDone);
      return (e as Error).message;
    }
    throw new Error(`it was to fail, and gave ${bytes.length} bytes`);
  };
  const CHANGED = 'Contract Dana.pdf has changed since you said yes. Nothing was sent.';

  it('are those the card was made from', () => {
    expect(bytesOf(shownOf(contract)[0]).toString()).toBe(WORDS);
    expect(bytesOf(shownOf(put('empty.txt', ''))[0])).toHaveLength(0);
  });

  it.each<[string, () => void]>([
    ['edited, at the same length', () => writeFileSync(contract, OTHER_WORDS)],
    ['longer', () => appendFileSync(contract, 'x')],
    ['shorter', () => truncateSync(contract, 5)],
    ['swapped for another', () => renameSync(put('new', OTHER_WORDS), contract)],
    [
      'a link now, even to the same bytes',
      () => {
        renameSync(contract, join(contracts, 'moved.pdf'));
        symlinkSync(join(contracts, 'moved.pdf'), contract);
      },
    ],
    [
      'in a folder that is a link now',
      () => {
        renameSync(contracts, join(home, 'Elsewhere'));
        symlinkSync(join(home, 'Elsewhere'), contracts);
      },
    ],
    ['known by a second name', () => linkSync(contract, join(home, 'second'))],
    [
      'a folder now',
      () => {
        unlinkSync(contract);
        mkdirSync(contract);
      },
    ],
    [
      'a pipe now',
      () => {
        unlinkSync(contract);
        execFileSync('mkfifo', [contract]);
      },
    ],
  ])('are refused when the file is %s', (_, change) => {
    const [shown] = shownOf(contract);
    change();
    expect(failure(shown)).toBe(CHANGED);
  });

  it.each<[string, 'open' | 'read', () => void]>([
    ['becomes a link as it is opened', 'open', () => swapForLink(contract)],
    ['comes to be in a linked folder as it is opened', 'open', () => swapForLink(contracts)],
    ['is swapped as it is opened', 'open', () => renameSync(put('new', OTHER_WORDS), contract)],
    ['grows as it is read', 'read', () => appendFileSync(contract, 'and a secret')],
    ['is written over as it is read', 'read', () => writeFileSync(contract, OTHER_WORDS)],
    ['is swapped as it is read', 'read', () => renameSync(put('new', OTHER_WORDS), contract)],
  ])('are refused when the file %s', (_, when, happens) => {
    const [shown] = shownOf(contract);
    meanwhile[when] = happens;
    expect(failure(shown)).toBe(CHANGED);
    expect(meanwhile[when]).toBeUndefined(); // it did happen
  });

  it('make no card when the file changes as the card is made', () => {
    for (const happens of [() => appendFileSync(contract, 'x'), () => writeFileSync(contract, OTHER_WORDS)]) {
      meanwhile.read = happens;
      expect(problemOf(contract)).toMatch(/is being changed just now\. Try again in a moment\.$/);
    }
    meanwhile.open = () => swapForLink(contract);
    expect(problemOf(contract)).toMatch(/is being changed just now/);
  });

  it('are refused when the file is gone', () => {
    const [shown] = shownOf(contract);
    unlinkSync(contract);
    expect(failure(shown)).toBe('Contract Dana.pdf is not there any more. Nothing was sent.');
  });

  it('never come under another name than the file’s, or by a path that isn’t the real one', () => {
    const [shown] = shownOf(contract);
    expect(failure({ ...shown, name: 'holiday.jpg' })).toMatch(/^holiday\.jpg has changed/);
    for (const path of [
      `${contracts}/./Contract Dana.pdf`,
      'Contract Dana.pdf',
      '~/Documents/Contracts/Contract Dana.pdf',
    ])
      expect(failure({ ...shown, path })).toBe(CHANGED);
  });
});

describe('a mail with a file', () => {
  let server: Awaited<ReturnType<typeof startMailServer>>;
  function settings({ address, imap, smtp }: MailAccount): void {
    mkdirSync(dirname(configPath()), { recursive: true });
    const mail = `[mail]\naddress = "${address}"\nimap = "${hostText(imap)}"\nsmtp = "${hostText(smtp)}"\n`;
    writeFileSync(configPath(), `[assistant]\non = true\n\n${mail}`);
  }
  beforeEach(async () => {
    server = await startMailServer();
    settings(server.account);
    writePrivateFile(mailPasswordPath(), passwordText(server.account, server.password));
    startRunning(Date.now());
    checkEpochOnce();
  });
  afterEach(async () => {
    await server.close();
    rmSync(mailPasswordPath(), { force: true });
  });

  type Args = Record<string, unknown>;
  const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
    ...toolCtx(contracts, readConfig(configPath())),
    hasRead: OWNER_SAID,
    ...over,
  });
  const MAIL = mailTool as unknown as ToolDef;
  const CHAT = assistantTool as unknown as ToolDef;
  const madeOf = (args: Args, tool = MAIL, over: Partial<ToolContext> = {}) => {
    const parsed = parseArgs(tool, { ...args });
    if (!parsed.ok) throw new Error(parsed.error);
    return tool.effect?.(parsed.args as never, ctx(over));
  };
  const draftOf = (...a: Parameters<typeof madeOf>): EffectDraft => {
    const made = madeOf(...a);
    if (!made || 'problem' in made) throw new Error(made?.problem ?? 'no card');
    return made;
  };
  const asked = (over: Args = {}): Args => ({
    ...{ action: 'send', to: DANA, subject: 'The contract', text: 'Here it is.', files: [contract] },
    ...over,
  });

  let causes = 0;
  /** The row of a call the owner said yes to. `over`: what is otherwise in it than its tool would write. */
  function saidYes(args: Args, over: Partial<EffectDraft> = {}): EffectRow {
    const draft = { ...draftOf(args), ...over };
    causes++;
    return proposeRow(draft, {
      ...{ model: 'local/ornith', origin: 'initiative', control: OWNER_SAID, content: draft.content ?? OWNER_SAID },
      ...{ tool: 'mail', args: draft.args ?? {}, key: sha(`files ${causes}`), cause: `job:${causes}` },
      ...{ state: 'held', due: Date.now(), by: 'owner' },
    });
  }
  const run = (row: EffectRow) => runEffect(row.id, { now: () => Date.now(), signal: new AbortController().signal });

  /** The files in a mail, as whoever gets it reads them. */
  function attached(raw: string): { name: string; bytes: Buffer }[] {
    const boundary = /boundary="([^"]+)"/.exec(raw)?.[1];
    const parts = boundary === undefined ? [] : raw.split(`--${boundary}`).slice(2, -1);
    return parts.map((part) => {
      const end = part.indexOf('\r\n\r\n');
      const head = part.slice(0, end).replace(/\r\n[ \t]+/g, ' ');
      expect(head).toMatch(/Content-Transfer-Encoding: base64/i);
      expect(head).toMatch(/Content-Disposition: attachment/i);
      return { name: /filename="?([^";\r]+)/.exec(head)?.[1] ?? '', bytes: Buffer.from(part.slice(end), 'base64') };
    });
  }

  it('has a card with the file on it, and the whole real path in what its row keeps', () => {
    const draft = draftOf(asked({ files: ['Contract Dana.pdf'] }));
    expect(draft).toMatchObject({
      ...{ kind: 'mail.sendFiles', scope: `to:${DANA}`, recipients: [DANA], args: { files: [contract] } },
      shown: { title: `Send a mail with a file to ${DANA}`, files: shownOf(contract) },
    });
    const two = draftOf(asked({ files: [contract, put('b.txt', 'b')] }));
    expect(two.shown.title).toBe(`Send a mail with 2 files to ${DANA}`);
  });

  it('carries what a file of the owner’s holds, on top of all that led to it', () => {
    expect(draftOf(asked()).content).toEqual(joined(OWNER_SAID, FILE_TEXT));
    expect(draftOf(asked(), MAIL, { hasRead: undefined }).content).toEqual(joined(UNLABELLED, FILE_TEXT));
  });

  it('is a plain mail when the call names no file', () => {
    for (const files of [[], [' '], '', undefined]) {
      const draft = draftOf(asked({ files }));
      expect(draft.kind).toBe('mail.send');
      expect(draft.shown).not.toHaveProperty('files');
      expect(draft.args).not.toHaveProperty('files');
    }
  });

  it('takes the files as a small model writes them', () => {
    for (const files of [contract, JSON.stringify([contract]), [{ path: contract }], [` ${contract} `]])
      expect(draftOf(asked({ files })).args).toMatchObject({ files: [contract] });
  });

  it('comes from the chat’s tool as the same row', () => {
    const draft = draftOf(asked({ action: 'mail' }), CHAT);
    expect(draft).toMatchObject({ tool: 'mail', kind: 'mail.sendFiles', args: { action: 'send', files: [contract] } });
  });

  const CALLS = [
    ['mail', MAIL, 'send'],
    ['mail, as a draft', MAIL, 'draft'],
    ['assistant', CHAT, 'mail'],
  ] as const;

  describe.each(CALLS)('by the tool %s', (_, tool, action) => {
    /** What the owner's rules say of the call, as the session that makes it asks them. */
    const judged = (files: string[], o: Partial<Parameters<typeof approvalFor>[3]> = {}) => {
      const state = { rules: { allow: [], ask: [], deny: [] }, cwd: contracts, ctx: ctx(), auto: false };
      return approvalFor(tool, asked({ action, files }), 'write', { ...state, allowed: new Set<string>(), ...o });
    };
    const rules = (o: { allow?: string[]; deny?: string[] }) => ({ allow: [], ask: [], deny: [], ...o });
    const { name } = tool;

    it.each<[string, Partial<Parameters<typeof approvalFor>[3]>]>([
      ['a rule allows the tool', { rules: rules({ allow: [name] }) }],
      ['a rule allows the folder', { rules: rules({ allow: [`${name}(~/Documents/**)`] }) }],
      ['a rule allows everything', { rules: rules({ allow: ['*', `${name}(**)`, 'read_file(**)'] }) }],
      ['auto mode is on', { auto: true, autoApproveNetwork: true }],
      ['the owner said “don’t ask again”', { allowed: new Set([name, 'mail', `${name}(**)`]) }],
      [
        'all of that is so',
        { rules: rules({ allow: ['*', name] }), auto: true, autoApproveNetwork: true, allowed: new Set([name, '*']) },
      ],
    ])('asks with its card when %s', (_when, allowed) => {
      const need = askForEffect(draftOf(asked({ action }), tool), judged([contract], allowed), undefined);
      // Only a request without a reason offers "always" and "don't ask again".
      expect(need).toMatchObject({ ask: true, reason: expect.stringMatching(/./) });
      expect(need.deny).toBeUndefined();
    });

    it('is denied by a rule that keeps one of its files from being read, however the call spells it', () => {
      const link = join(home, 'holiday.pdf');
      symlinkSync(contract, link);
      symlinkSync(contracts, join(home, 'pictures'));
      const spellings = [
        ...[
          contract,
          'Contract Dana.pdf',
          './Contract Dana.pdf',
          ` ${contract} `,
          `${contracts}/../Contracts/Contract Dana.pdf`,
        ],
        ...['~/Documents/Contracts/Contract Dana.pdf', link, join(home, 'pictures', 'Contract Dana.pdf')],
        ...(process.platform === 'darwin' ? [join(home, 'documents', 'CONTRACTS', 'contract dana.PDF')] : []),
      ];
      const other = join(home, 'notes.txt');
      writeFileSync(other, 'x');
      for (const deny of ['read_file(~/Documents/Contracts/**)', `${name}(~/Documents/Contracts/**)`]) {
        // A rule that allows the same doesn't lift it, nor does a mode.
        const state = { rules: rules({ deny: [deny], allow: ['*', name] }), auto: true, allowed: new Set([name]) };
        for (const file of spellings)
          expect(judged([other, file], state).deny, `${deny} ${file}`).toMatch(/a deny rule/);
        expect(judged([other], state).deny).toBeUndefined();
        expect(judged([], state).deny).toBeUndefined();
      }
    });

    it('may have a rule for a folder, which is no mistake', () => {
      expect(knownTools().takesPattern(name)).toBe(true);
    });
  });

  it('asks for each draft with a file: one press in the mail program sends it', () => {
    expect(draftOf(asked({ action: 'draft' }))).toMatchObject({
      ...{ kind: 'mail.draft', asks: DRAFT_ASKS },
      shown: { title: `Leave a draft with a file to ${DANA}`, files: shownOf(contract) },
    });
    // Also one whose words draft_reply wrote, which is left unasked without a file.
    const from = { from: DANA, to: ['me@example.com'], cc: [], messageId: 'rent-1@example.com', references: [] };
    getDb()
      .prepare(
        `INSERT INTO inbox (source, external, rev, kind, at, got, who, thread, title, body, data, label)
         VALUES ('mail', 'in:1', '', 'mail.new', 1, 1, ?, 'rent-1@example.com', 'Rent', 'Well?', ?, ?)`,
      )
      .run(
        `mail:${DANA}`,
        JSON.stringify({ uid: 1, validity: 1, ...from, files: [], proven: true }),
        JSON.stringify({ writers: [`mail:${DANA}`], holds: { mail: [DANA] } }),
      );
    getDb()
      .prepare("INSERT INTO drafts (kind, args, label, run, made) VALUES ('mail.send', ?, ?, 'run-1', 2)")
      .run(
        JSON.stringify({ thread: 'rent-1@example.com', text: 'Here.' }),
        JSON.stringify({ writers: ['owner'], holds: {} }),
      );
    expect(draftOf({ action: 'draft', draft: 1 }).asks).toBeUndefined();
    expect(draftOf({ action: 'draft', draft: 1, files: [contract] }).asks).toBe(DRAFT_ASKS);
  });

  it('is no card when a file can’t go, and says why to the model', () => {
    expect(madeOf(asked({ files: [contracts] }))).toEqual({ problem: expect.stringMatching(/is a folder/) });
    expect(madeOf(asked({ files: [contract, put('.env', 'x')] }))).toEqual({
      problem: expect.stringMatching(/so quail doesn't send it/),
    });
  });

  it('goes through its own performer, byte for byte, whatever kind of file it is', async () => {
    const mixed = 'one\ntwo\r\nthree\r.\n.dot\nFrom me\n';
    const files = [
      contract,
      put('data.bin', Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) % 256))),
      put('lines.txt', mixed),
      put('page.html', `<p>å</p>\n${mixed}`),
      put('old.eml', `Subject: x\n\n${mixed}`),
      put('empty.csv', ''),
    ];
    const row = saidYes(asked({ files }));
    expect(await performerOf('mail.sendFiles').look(row)).toBe('unsure');
    const after = await run(row);
    expect(after).toMatchObject({ state: 'done', receipt: { text: `Sent to ${DANA}: The contract.` } });
    expect(server.box.sent).toHaveLength(1);
    const got = attached(server.box.sent[0].raw);
    expect(got.map(({ name }) => name)).toEqual(files.map((f) => basename(f)));
    for (const [i, path] of files.entries()) expect(got[i].bytes.equals(readFileSync(path)), path).toBe(true);
    expect(attached(server.box.box('Sent')?.mails[0].raw?.toString() ?? '')).toEqual(got);
  });

  it('keeps a name with quotes, commas and other letters in its place in the header', async () => {
    const odd = put('Räkning "3"; filename=evil.exe, slut.pdf', 'x');
    await run(saidYes(asked({ files: [odd] })));
    const { raw } = server.box.sent[0];
    const disposition = /Content-Disposition: (.*(?:\r\n[ \t].*)*)/i.exec(raw)?.[1].replace(/\r\n[ \t]+/g, ' ') ?? '';
    expect(disposition).not.toMatch(/filename="?evil/i);
    const coded = [...disposition.matchAll(/filename\*\d*\*?=(?:utf-8'')?"?([^;"\r]+)/gi)].map((m) => m[1]).join('');
    expect(decodeURIComponent(coded).normalize('NFC')).toBe(basename(odd).normalize('NFC'));
  });

  it.each<[string, () => void, string]>([
    ['has changed', () => writeFileSync(contract, OTHER_WORDS), 'has changed since you said yes'],
    ['is gone', () => unlinkSync(contract), 'is not there any more'],
  ])('sends nothing when one of its files %s since the yes', async (_, change, why) => {
    const row = saidYes(asked({ files: [put('first.txt', 'x'), contract] }));
    change();
    expect(await run(row)).toMatchObject({
      state: 'failed',
      why: `Contract Dana.pdf ${why}. Nothing was sent.`,
    });
    expect(server.box.sent).toHaveLength(0);
  });

  it('sends the bytes it checked, though the file changes while the mail is on its way', async () => {
    const going = run(saidYes(asked()));
    await vi.waitFor(() => expect(server.box.askedToSend.length).toBeGreaterThan(0), { interval: 1 });
    writeFileSync(contract, OTHER_WORDS);
    expect((await going).state).toBe('done');
    expect(attached(server.box.sent[0].raw)[0].bytes.toString()).toBe(WORDS);
    expect(attached(server.box.box('Sent')?.mails[0].raw?.toString() ?? '')[0].bytes.toString()).toBe(WORDS);
  });

  it('is written anew for another file of the same name and length', async () => {
    const outbox = await openOutbox(server.account);
    for (const words of [WORDS, OTHER_WORDS]) {
      const files = [{ name: 'Contract Dana.pdf', bytes: Buffer.from(words) }];
      const mail = { messageId: `${'a'.repeat(32)}@example.com`, to: [DANA], cc: [], subject: 'x', text: 'x', files };
      await outbox.send(mail, new AbortController().signal);
      expect(attached(server.box.sent.at(-1)?.raw ?? '')[0].bytes.toString()).toBe(words);
    }
  });

  it('sends nothing from a row whose files are not its card’s', async () => {
    const other = put('other.txt', 'other');
    const { args, shown } = draftOf(asked());
    const bothShown = [...shownOf(contract), ...shownOf(other)];
    const rows: Partial<EffectDraft>[] = [
      { args: { ...args, files: [other] } },
      { args: { ...args, files: [contract, other] } },
      { args: { ...args, files: [] } },
      { shown: { ...shown, files: bothShown } },
      { shown: { title: shown.title, rows: shown.rows, body: shown.body } },
      { kind: 'mail.send' },
      { kind: 'mail.send', args: { ...args, files: [] } },
    ];
    for (const over of rows)
      expect(await run(saidYes(asked(), over))).toMatchObject({
        state: 'failed',
        why: expect.stringMatching(/isn't what the card shows/),
      });
    expect(server.box.sent).toHaveLength(0);
  });

  it('sends nothing from a private place, also when the card has that very file on it', async () => {
    const key = join(home, '.ssh', 'id_test');
    mkdirSync(dirname(key), { recursive: true });
    writeFileSync(key, 'not a key');
    for (const path of [key, put('.env', 'TOKEN=x')]) {
      const { args, shown } = draftOf(asked());
      const row = saidYes(asked(), { args: { ...args, files: [path] }, shown: { ...shown, files: shownOf(path) } });
      expect(await run(row)).toMatchObject({
        state: 'failed',
        why: expect.stringMatching(/, so quail doesn't send it\. Nothing was sent\.$/),
      });
    }
    expect(server.box.sent).toHaveLength(0);
  });

  it('finds one that went out before by its id, though its file has changed since, and sends no second', async () => {
    const row = saidYes(asked());
    const id = `${row.key.slice(0, 32)}@example.com`;
    server.box.box('Sent')?.save(Buffer.from(`Message-ID: <${id}>\r\nSubject: x\r\n\r\nx\r\n`), ['\\Seen']);
    writeFileSync(contract, 'changed');
    expect(await run(row)).toMatchObject({
      state: 'done',
      receipt: { text: expect.stringMatching(/It was in Sent already/) },
    });
    expect(server.box.sent).toHaveLength(0);
  });

  it('is not sent a second time after quail died halfway', async () => {
    const row = saidYes(asked());
    const then = Date.now() - 60 * 60_000;
    getDb().prepare("UPDATE effects SET state = 'sending', changed = ? WHERE id = ?").run(then, row.id);
    await settleUnfinished(Date.now());
    expect(readEffect(row.id)?.state).toBe('unknown');
    expect(server.box.sent).toHaveLength(0);
  });

  it('has longer to go out the larger it is', () => {
    const plain = performerOf('mail.send').takes?.(saidYes(asked({ files: undefined })))?.ms ?? 0;
    const row = saidYes(asked({ files: [put('big.bin', Buffer.alloc(MOST_BYTES))] }));
    expect(performerOf('mail.sendFiles').takes?.(row)?.ms).toBeGreaterThan(plain + 300_000);
  });

  it('leaves a draft as large as a mail may be, which Undo takes back unless it was changed there', async () => {
    const big = put('big.bin', Buffer.alloc(MOST_BYTES, 'quail '));
    const drafts = () => server.box.box('Drafts')?.mails ?? [];
    const after = await run(saidYes(asked({ action: 'draft', files: [big] })));
    expect(after.state).toBe('done');
    expect(await performerOf('mail.draft').undo?.(after)).toBe('undone');
    expect(drafts()).toHaveLength(0);

    const again = await run(saidYes(asked({ action: 'draft' })));
    const raw = drafts()[0].raw as Buffer;
    const at = raw.indexOf(Buffer.from(WORDS).toString('base64').slice(0, 20));
    expect(at).toBeGreaterThan(0);
    raw[at] = 'K'.charCodeAt(0);
    expect(await performerOf('mail.draft').undo?.(again)).toBe('changed');
    expect(drafts()).toHaveLength(1);
  }, 60_000);

  it('leaves no draft with a file that changed since the yes', async () => {
    const row = saidYes(asked({ action: 'draft' }));
    writeFileSync(contract, 'changed');
    expect((await run(row)).state).toBe('failed');
    expect(server.box.box('Drafts')?.mails).toHaveLength(0);
  });

  it('is another card once its file has changed, so the yes to the first is none to it', () => {
    const row = saidYes(asked());
    const shownNow = () => {
      const call = askTool(row);
      if ('problem' in call) throw new Error(call.problem);
      return call.draft.shown;
    };
    expect(shownNow()).toEqual(row.shown);
    writeFileSync(contract, OTHER_WORDS);
    expect(shownNow()).not.toEqual(row.shown);
  });

  it('is refused by the outbox with a name that could end a header, and with more than a mail may carry', async () => {
    const outbox = await openOutbox(server.account);
    const bytes = Buffer.from('x');
    const named = (name: string) => [{ name, bytes }];
    const wrong: OutgoingMail['files'][] = [
      ...['a\r\nBcc: eve@evil.example', 'a\u202eb', '../a', '', '=?utf-8?Q?a.exe?='].map(named),
      Array.from({ length: MOST_FILES + 1 }, () => ({ name: 'a', bytes })),
      [{ name: 'a', bytes: Buffer.alloc(MOST_BYTES + 1) }],
    ];
    for (const files of wrong) {
      const mail = { messageId: `${'b'.repeat(32)}@example.com`, to: [DANA], cc: [], subject: 'x', text: 'x', files };
      await expect(outbox.send(mail, new AbortController().signal)).rejects.toBeInstanceOf(NotDone);
    }
    expect(server.box.sent).toHaveLength(0);
  });
});
