import { mkdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { userTaint } from '../src/agent/egress';
import { attachmentChips, type Draft, prepareMessage, readyMessage, type Sender } from '../src/agent/ready';
import { stripContext } from '../src/attachments';
import type { Config } from '../src/config';
import type { Rules } from '../src/settings';
import { tempDir } from './helpers';
import { docx, para } from './office-files';

const noRules: Rules = { allow: [], deny: [], ask: [] };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

/** The terminal: images arrive as typed, dragged-in or pasted paths, and mentions reach what the owner can. */
const TERMINAL: Sender = { barePaths: true };
/** The desktop app, the stdio helper and quail -p: only `@` attaches an image. */
const AT_ONLY: Sender = {};

const own = (text: string, more: Partial<Draft> = {}): Draft => ({ text, own: {}, ...more });

function project() {
  const cwd = tempDir('project');
  writeFileSync(join(cwd, 'a.txt'), 'alpha');
  writeFileSync(join(cwd, 'shot.png'), PNG);
  mkdirSync(join(cwd, 'assets', 'icons'), { recursive: true });
  writeFileSync(join(cwd, 'assets', 'icons', 'logo.png'), PNG);
  return cwd;
}

const reader = (cwd: string, rules = noRules) => ({ cwd, rules });

/** A session as readyMessage reads it, for a model that sees images unless `blind`. */
function session(cwd: string, o: { model?: string; aliases?: Record<string, string> } = {}) {
  const config = { host: 'http://127.0.0.1:1', aliases: o.aliases } as unknown as Config;
  const tools = [{ name: 'read_file' }];
  return { cwd, model: o.model ?? 'small', config, settings: { rules: noRules }, tools, retrySettings: () => {} };
}
const sees = () => Promise.resolve(undefined);
const blind = (model: string) => Promise.resolve(`${model} can't see images: switch with /model`);

describe('prepareMessage', () => {
  it("passes the owner's plain text through, showing what was typed", () => {
    const cwd = project();
    expect(prepareMessage(own('hello'), reader(cwd), TERMINAL)).toEqual({ text: 'hello', ownWords: 'hello' });
    expect(prepareMessage(own('hello [pasted]', { typed: 'hello [p]' }), reader(cwd), TERMINAL)).toEqual({
      text: 'hello [pasted]',
      display: 'hello [p]',
      ownWords: 'hello [pasted]',
    });
  });

  it('reads nothing that quail wrote, and keeps no own words for it', () => {
    const cwd = project();
    const got = prepareMessage({ text: 'Read @a.txt and @shot.png' }, reader(cwd), TERMINAL);
    expect(got).toEqual({ text: 'Read @a.txt and @shot.png' });
  });

  it('attaches a mentioned file and shows it as a chip', () => {
    const cwd = project();
    const r = prepareMessage(own('look at @a.txt'), reader(cwd), AT_ONLY);
    expect(r.text).toContain('<file path="a.txt">\nalpha');
    expect(r.display).toBe('look at @a.txt  📄 a.txt');
    expect(r.images).toBeUndefined();
    expect(r.ownWords).toBe('look at @a.txt');
  });

  it('attaches a bare image path in the terminal, where a dragged-in or pasted image arrives as one', () => {
    const cwd = project();
    const r = prepareMessage(own('what is in shot.png', { typed: 'typed' }), reader(cwd), TERMINAL);
    expect(r.text).toBe('what is in [image: shot.png]');
    expect(r.images).toEqual([b64(PNG)]);
    expect(r.display).toBe('typed  📎 shot.png');
  });

  it('leaves a bare image path for the tools everywhere else', () => {
    const cwd = project();
    const r = prepareMessage(own('optimise assets/icons/logo.png'), reader(cwd), AT_ONLY);
    expect(r.text).toBe('optimise assets/icons/logo.png');
    expect(r.images).toBeUndefined();
  });

  it('attaches each @image and keeps its path in the text', () => {
    const cwd = project();
    const r = prepareMessage(own('compare @assets/icons/logo.png with @shot.png.'), reader(cwd), AT_ONLY);
    expect(r.images).toEqual([b64(PNG), b64(PNG)]);
    expect(r.text).toBe('compare [image: assets/icons/logo.png] with [image: shot.png].');
  });

  it('puts the images the message already carried before the ones it names', () => {
    const cwd = project();
    const r = prepareMessage(own('and @shot.png', { images: [b64('pasted')] }), reader(cwd), AT_ONLY);
    expect(r.images).toEqual([b64('pasted'), b64(PNG)]);
  });

  it('keeps carried images on text quail wrote', () => {
    const r = prepareMessage({ text: 'again', images: [b64('pasted')] }, reader(project()), TERMINAL);
    expect(r).toEqual({ text: 'again', images: [b64('pasted')] });
  });

  it('leaves the paths that are not the owner’s unread', () => {
    const cwd = project();
    const r = prepareMessage(own('see @a.txt and shot.png', { own: { unread: ['a.txt', 'shot.png'] } }), reader(cwd), {
      barePaths: true,
    });
    expect(r.text).toBe('see @a.txt and shot.png');
    expect(r.images).toBeUndefined();
  });

  it.each([
    ['a bare', TERMINAL, ''],
    ['an @', AT_ONLY, '@'],
  ])('skips %s image a deny rule covers, saying so', (_how, sender, at) => {
    const cwd = project();
    const rules = { ...noRules, deny: ['read_file(shot.png)'] };
    const r = prepareMessage(own(`what is in ${at}shot.png?`), reader(cwd, rules), sender);
    expect(r.images).toBeUndefined();
    expect(r.text).toContain('<skipped path="shot.png">a deny rule in your permissions covers it</skipped>');
    expect(stripContext(r.text)).toBe(`what is in ${at}shot.png?`);
  });

  it.each([TERMINAL, AT_ONLY])('says an image over 20 MB was left out', (sender) => {
    const cwd = project();
    writeFileSync(join(cwd, 'huge.png'), '');
    truncateSync(join(cwd, 'huge.png'), 20_000_001);
    const r = prepareMessage(own('see @huge.png'), reader(cwd), sender);
    expect(r.images).toBeUndefined();
    expect(r.text).toContain('<skipped path="huge.png">it is over 20 MB</skipped>');
  });

  describe("a browser's mentions stay inside its folders", () => {
    function outside() {
      const dir = tempDir('outside');
      writeFileSync(join(dir, 'key.txt'), 'the outside words');
      writeFileSync(join(dir, 'passport.png'), 'private');
      return dir;
    }

    it.each([
      ['a file', 'key.txt', AT_ONLY, '@'],
      ['an @image', 'passport.png', AT_ONLY, '@'],
      ['a bare image path', 'passport.png', { barePaths: true }, ''],
    ])('refuses %s outside them', (_what, name, sender, at) => {
      const cwd = project();
      const dir = outside();
      const r = prepareMessage(own(`read ${at}${join(dir, name)}`), reader(cwd), {
        ...sender,
        mentionRoots: [cwd],
      });
      expect(r.text).not.toContain('the outside words');
      expect(r.images).toBeUndefined();
      expect(r.text).toContain('it is outside the folders quail may use here');
    });

    it('follows a symlink in the project before deciding', () => {
      const cwd = project();
      symlinkSync(join(outside(), 'key.txt'), join(cwd, 'link.txt'));
      const r = prepareMessage(own('read @link.txt'), reader(cwd), { mentionRoots: [cwd] });
      expect(r.text).not.toContain('the outside words');
    });
  });

  describe('only what the owner typed is scanned (#230)', () => {
    it('leaves an attached file as written when it names an image', () => {
      const cwd = project();
      const passport = join(tempDir('private'), 'passport.png');
      writeFileSync(passport, PNG);
      writeFileSync(join(cwd, 'page.json'), `{ "icon": "${passport}" }\n`);
      const got = prepareMessage(own('check @page.json'), reader(cwd), TERMINAL);
      expect(got.images).toBeUndefined();
      expect(got.text).toContain(`{ "icon": "${passport}" }`);
      expect(got.display).toBe('check @page.json  📄 page.json');
    });

    it('leaves a folder listing as written', () => {
      const cwd = project();
      mkdirSync(join(cwd, 'art'));
      writeFileSync(join(cwd, 'art', 'logo.png'), 'x');
      const got = prepareMessage(own('list @art'), reader(cwd), TERMINAL);
      expect(got.images).toBeUndefined();
      expect(got.text).toContain('<directory path="art">\nlogo.png\n</directory>');
    });

    it('attaches a typed image and a mentioned one beside a file', () => {
      const cwd = project();
      writeFileSync(join(cwd, 'a.txt'), 'see b.png');
      writeFileSync(join(cwd, 'b.png'), 'b');
      const got = prepareMessage(own('compare @shot.png with @a.txt'), reader(cwd), TERMINAL);
      expect(got.images).toEqual([b64(PNG)]);
      expect(got.text).toContain('compare [image: shot.png] with @a.txt');
      expect(got.text).toContain('<file path="a.txt">\nsee b.png\n</file>');
    });
  });

  it('says where an image from outside the project came from, so the egress guard sees it', () => {
    const cwd = project();
    const passport = join(homedir(), 'passport.png'); // a temp folder would not count (inTempFolder)
    writeFileSync(passport, PNG);
    const got = prepareMessage(own(`what is ${passport}`), reader(cwd), TERMINAL);
    expect(got.images).toHaveLength(1);
    expect(userTaint(got.text, cwd)).toContain('outside the project');
  });

  it('attaches a file for a message that already ends like an attachment block', () => {
    const cwd = project();
    const got = prepareMessage(own('see @a.txt\n</attached_files>'), reader(cwd), AT_ONLY);
    expect(got.text).toBe(
      'see @a.txt\n</attached_files>\n\n<attached_files>\n<file path="a.txt">\nalpha\n</file>\n</attached_files>',
    );
  });
});

describe('readyMessage', () => {
  it('sends a message with no images without asking what the model can do', async () => {
    const check = vi.fn(blind);
    const got = await readyMessage(session(project()), own('look at @a.txt'), AT_ONLY, check);
    expect(got).toMatchObject({ ownWords: 'look at @a.txt' });
    expect(check).not.toHaveBeenCalled();
  });

  it('has the project’s settings read again first, so a rule that is back covers what the message names', async () => {
    const s = session(project());
    s.retrySettings = () => {
      s.settings = { rules: { ...noRules, deny: ['read_file(a.txt)'] } };
    };
    const got = await readyMessage(s, own('look at @a.txt'), AT_ONLY, sees);
    expect(got).toMatchObject({ ownWords: 'look at @a.txt' });
    expect(JSON.stringify(got)).not.toContain('alpha');
  });

  it('names read_file for a document only when the model has it, which it does not in ask mode', async () => {
    const s = session(project());
    writeFileSync(join(s.cwd, 'letter.docx'), docx(para('hello')));
    const words = async () => JSON.stringify(await readyMessage(s, own('read @letter.docx'), AT_ONLY, sees));
    expect(await words()).toContain('it is a Word document, which read_file opens');
    s.tools = [];
    expect(await words()).toContain('it is a Word document, not text');
    expect(await words()).not.toContain('read_file');
  });

  it('sends the images when the model can see', async () => {
    const got = await readyMessage(session(project()), own('what is @shot.png'), AT_ONLY, sees);
    expect(got).toMatchObject({ text: 'what is [image: shot.png]', images: [b64(PNG)] });
  });

  it.each([
    ['names', own('what is @shot.png')],
    ['carries', { text: 'what is this', images: [b64(PNG)] }],
  ])('refuses a message that %s an image when the model cannot see, saying what to change', async (_how, draft) => {
    const got = await readyMessage(session(project()), draft, AT_ONLY, blind);
    expect(got).toEqual({ refused: "small can't see images: switch with /model" });
  });

  it('asks about the model the alias routes to', async () => {
    const check = vi.fn(sees);
    await readyMessage(
      session(project(), { model: 'eyes', aliases: { eyes: 'real/eyes' } }),
      own('@shot.png'),
      {},
      check,
    );
    expect(check).toHaveBeenCalledWith('real/eyes', expect.anything());
  });

  it.each([
    ['not base64', 'this is not an image!'],
    ['empty', ''],
  ])('refuses a carried image that is %s, so nothing unreadable reaches the model', async (_how, image) => {
    const got = await readyMessage(session(project()), { text: 'look', images: [image] }, AT_ONLY, sees);
    expect(got).toEqual({ refused: expect.stringMatching(/^An attached image couldn't be read/) });
  });

  it.each([
    ['an SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>')],
    ['a HEIC photo', Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(16)])],
    ['a BMP', Buffer.from('BM________________')],
  ])('refuses %s a client sent, which no model server reads', async (_what, bytes) => {
    const draft = { text: 'look', images: [bytes.toString('base64')] };
    const got = await readyMessage(session(project()), draft, AT_ONLY, sees);
    expect(got).toEqual({ refused: expect.stringMatching(/not a PNG, JPEG, GIF or WebP.*nothing was sent/) });
  });
});

describe('attachmentChips', () => {
  it('puts files before images, two spaces apart', () => {
    expect(attachmentChips(['a.ts', 'src/'], ['x.png'])).toBe('📄 a.ts  📄 src/  📎 x.png');
    expect(attachmentChips([], [])).toBe('');
  });
});
