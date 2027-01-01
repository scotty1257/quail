import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonical, digestOf, keyAfter, keyOf, type Shown, startInvitedTo } from '../src/autonomy/digest';
import type { EffectDraft } from '../src/autonomy/effect';
import { KINDS } from '../src/autonomy/kinds';
import { signedText } from '../src/doorbell/types';

const ANA = 'ana@example.com';

/** A mail with a file, as a tool describes it. The odd names are there for sorts that depend on the language. */
const DRAFT = {
  kind: 'mail.sendFiles',
  scope: `to:${ANA},zoe@example.com`,
  recipients: [ANA, 'zoe@example.com'],
  shown: {
    title: `Send a mail to ${ANA}`,
    rows: [{ label: 'When', value: 'Thursday 31 December 2026, 13:00' }],
    body: 'Grüße\n“Ja”',
    files: [{ name: 'Über uns.pdf', path: '/tmp/Über uns.pdf', size: 12, sha256: 'ab'.repeat(32) }],
  },
  notBefore: Date.UTC(2026, 11, 28, 7),
  asks: 'it goes out with a file',
} satisfies EffectDraft;

const MAIL: Shown = {
  tool: 'mail',
  args: { to: ANA, ä: 1, z: 2, Z: 3, a: [2, null, true] },
  kind: DRAFT.kind,
  scope: DRAFT.scope,
  recipients: DRAFT.recipients,
  shown: DRAFT.shown,
};

describe('canonical', () => {
  it('puts keys in order at every depth and leaves lists as they are', () => {
    expect(canonical({ b: { d: 1, c: 'x' }, a: [2, null, false] })).toBe('{"a":[2,null,false],"b":{"c":"x","d":1}}');
    expect(canonical([])).toBe('[]');
    expect(canonical('a "b"\n')).toBe('"a \\"b\\"\\n"');
  });

  it('gives a value the text it has after it was saved, when a part of it was undefined', () => {
    const title = { title: 'Lunch' };
    expect(canonical({ ...title, body: undefined } as unknown as typeof title)).toBe(canonical(title));
  });
});

describe('digestOf', () => {
  it('is the same for the same draft, however its keys and people are ordered', () => {
    const args = Object.fromEntries(Object.entries(MAIL.args as object).reverse());
    const recipients = ['zoe@example.com', ANA];
    expect(digestOf({ ...MAIL, args, recipients })).toBe(digestOf(MAIL));
    expect(digestOf(MAIL)).toMatch(/^[0-9a-f]{64}$/);
    expect(recipients).toEqual(['zoe@example.com', ANA]); // what it was given stays as it was
  });

  it.each<[string, Partial<Shown>]>([
    ['the tool', { tool: 'assistant' }],
    ['an argument', { args: { ...(MAIL.args as object), z: '2' } }],
    ['the kind', { kind: 'mail.send' }],
    ['the place', { scope: `to:${ANA}` }],
    ['a recipient more', { recipients: [...MAIL.recipients, 'eve@evil.example'] }],
    ['a word on the card', { shown: { ...DRAFT.shown, body: 'Grüße\n"Ja"' } }],
    [
      'the bytes of a file',
      { shown: { ...DRAFT.shown, files: [{ ...DRAFT.shown.files[0], sha256: 'cd'.repeat(32) }] } },
    ],
  ])('is another one when %s is different', (_, change) => {
    expect(digestOf({ ...MAIL, ...change })).not.toBe(digestOf(MAIL));
  });

  describe('in another process', () => {
    let dir = '';
    let script = '';

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'quail-digest-'));
      script = join(dir, 'digest.cjs');
      await build({
        stdin: {
          contents: `import { digestOf } from './src/autonomy/digest';
            process.stdout.write(digestOf(JSON.parse(process.argv[2])));`,
          resolveDir: join(__dirname, '..'),
        },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outfile: script,
      });
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    // Swedish sorts ä after z and German before it, so a sort by language gives two digests.
    it.each([
      ['de_DE.UTF-8', 'Europe/Berlin'],
      ['de_DE.UTF-8', 'Asia/Tokyo'],
      ['sv_SE.UTF-8', 'America/New_York'],
    ])('is the same under LC_ALL=%s and TZ=%s', (LC_ALL, TZ) => {
      const child = spawnSync(process.execPath, [script, JSON.stringify(MAIL)], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, LC_ALL, TZ },
      });
      expect(child.stderr).toBe('');
      expect(child.stdout).toBe(digestOf(MAIL));
    });
  });
});

describe('keyOf: a run that starts again finds its own rows, however it words them', () => {
  const shown = (kind: string, args: string, o: Partial<Shown> = {}): Shown => ({
    tool: 'x',
    args,
    kind,
    scope: 's',
    recipients: [],
    shown: args,
    ...o,
  });
  const key = (e: Shown, nth = 0, cause = 'job:7') => keyOf(cause, e, digestOf(e), nth);

  it('names what others will see by its cause and place, so one cause reaches one place once', () => {
    const mail = (args: string, scope = `to:${ANA}`) => shown('mail.send', args, { scope, recipients: [ANA] });
    expect(key(mail('one'))).toBe(key(mail('two'), 3));
    expect(key(mail('one'))).not.toBe(key(mail('one'), 0, 'job:8'));
    expect(key(mail('one'))).not.toBe(key(mail('one', 'to:bob@example.com')));
  });

  it('names an invitation by the start of its event too, so one run can invite the same people to two', () => {
    const invite = (args: Record<string, string | number>) => ({
      ...shown('event.invite', '', { scope: `to:${ANA}`, recipients: [ANA] }),
      args,
    });
    const lunch = key(invite({ title: 'Lunch', when: '2026-12-31 13:00' }));
    expect(key(invite({ title: 'Lunch with Ana', when: '2026-12-31 13:00', minutes: 90 }), 2)).toBe(lunch);
    expect(key(invite({ title: 'Lunch', when: '2026-12-31 14:00' }))).not.toBe(lunch);
  });

  it('reads a start from an invitation and from no other kind, whatever that has for when', () => {
    const args = { when: '2026-12-31 13:00' };
    expect(startInvitedTo({ kind: 'event.invite', args })).toBe('2026-12-31 13:00');
    for (const kind of Object.keys(KINDS).filter((name) => name !== 'event.invite'))
      expect(startInvitedTo({ kind, args }), kind).toBeUndefined();
    for (const none of [undefined, null, 'x', [], { when: 5 }])
      expect(startInvitedTo({ kind: 'event.invite', args: none })).toBeUndefined();
  });

  it('counts what adds a new thing, so two reminders of one run are two', () => {
    const reminder = (args: string, scope = 'list:Quail') => shown('reminder.add', args, { scope });
    expect(key(reminder('call Ana'), 0)).toBe(key(reminder('phone Ana', 'list:Home'), 0));
    expect(key(reminder('call Ana'), 0)).not.toBe(key(reminder('call Ana'), 1));
    expect(key(reminder('call Ana'), 0)).not.toBe(key(shown('note.add', 'call Ana'), 0));
  });

  it('names the rest by what it does, so a better version of a file is written too', () => {
    const file = (args: string, scope = 'folder:/a') => shown('file.write', args, { scope });
    expect(key(file('x'), 0)).toBe(key(file('x'), 5));
    expect(key(file('x'))).not.toBe(key(file('y')));
    expect(key(file('x'))).not.toBe(key(file('x', 'folder:/b')));
  });
});

describe('keyAfter', () => {
  it('names the row that took the place of another by both, and by why', () => {
    const names = [
      keyAfter('k', 'edit', 'd'),
      keyAfter('k', 'again', 'd'),
      keyAfter('k', 'edit', 'e'),
      keyAfter('l', 'edit', 'd'),
      'k',
    ];
    expect(new Set(names).size).toBe(names.length);
    expect(keyAfter('k', 'edit', 'd')).toBe(names[0]);
  });
});

describe('signedText: what a phone’s passkey signs', () => {
  it('is another text for another card, another posting, another answer and other words', () => {
    const texts = [
      signedText({ name: 'a', nonce: '1' }, 'yes'),
      signedText({ name: 'b', nonce: '1' }, 'yes'),
      signedText({ name: 'a', nonce: '2' }, 'yes'),
      signedText({ name: 'a' }, 'yes'),
      signedText({ name: 'a', nonce: '1' }, 'reply'),
      signedText({ name: 'a', nonce: '1' }, 'reply', 'Thursday'),
    ];
    expect(new Set(texts).size).toBe(texts.length);
    expect(texts[0]).toBe('["quail","yes","a","1",""]');
  });
});
