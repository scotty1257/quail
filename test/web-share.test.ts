import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerFile, shareDocument } from '../src/interaction/share';
import {
  answerTarget,
  canShareFiles,
  conversationTarget,
  engineFile,
  isShareCancel,
  prepareShare,
  runShare,
  type ShareBrowser,
  ShareCache,
  type ShareDocuments,
  type SharedFile,
  savedFile,
  shareAnnouncement,
  shareItems,
  shareLabel,
} from '../web/src/share';
import { COPY_NOT_ALLOWED, copyText, SHARE_NOT_OPENED, ShareMenu, shareFile } from '../web/src/views/ShareMenu';

const DATE = new Date(2026, 11, 13, 9, 30);

describe('shareItems', () => {
  it('offers copy and the two downloads everywhere', () => {
    expect(shareItems(false)).toEqual([
      { id: 'copyMarkdown', label: 'Copy as Markdown' },
      { id: 'downloadMarkdown', label: 'Download Markdown' },
      { id: 'downloadHtml', label: 'Download HTML' },
    ]);
  });

  it('adds Share… last, only where the system takes a file', () => {
    expect(shareItems(true).map((i) => i.label)).toEqual([
      'Copy as Markdown',
      'Download Markdown',
      'Download HTML',
      'Share…',
    ]);
  });
});

describe('canShareFiles', () => {
  it('asks the browser about a real HTML file', () => {
    const canShare = vi.fn((_data: { files: File[] }) => true);
    expect(canShareFiles({ canShare, share: async () => {} })).toBe(true);
    const [file] = canShare.mock.calls[0][0].files;
    expect(file.name).toBe('quail.html');
    expect(file.type).toBe('text/html');
  });

  it('is false when the browser says no, cannot be asked, cannot share, or throws', () => {
    expect(canShareFiles({ canShare: () => false, share: async () => {} })).toBe(false);
    expect(canShareFiles({ share: async () => {} })).toBe(false);
    expect(canShareFiles({ canShare: () => true })).toBe(false);
    expect(canShareFiles(undefined)).toBe(false);
    const throws = () => {
      throw new TypeError('no files');
    };
    expect(canShareFiles({ canShare: throws, share: async () => {} })).toBe(false);
    // A truthy answer that is not `true` is not a yes.
    expect(canShareFiles({ canShare: () => 'yes' as unknown as boolean, share: async () => {} })).toBe(false);
  });
});

function recorder() {
  const did: unknown[] = [];
  const browser: ShareBrowser = {
    copy: async (text) => void did.push(['copy', await text]),
    download: (file) => void did.push(['download', file.name]),
    share: async (file) => void did.push(['share', file.name]),
  };
  return { did, browser };
}

const DOCS: ShareDocuments = {
  markdown: 'the **answer**',
  markdownFile: { name: 'a.md', mime: 'text/markdown', text: '# a' },
  htmlFile: { name: 'a.html', mime: 'text/html', text: '<!doctype html>' },
};
const ACTIONS = ['copyMarkdown', 'downloadMarkdown', 'downloadHtml', 'shareSheet'] as const;

/** A target whose documents arrive only when the test says so. */
function slowTarget() {
  let arrive: (d: ShareDocuments) => void = () => {};
  let fail: (e: Error) => void = () => {};
  const documents = new Promise<ShareDocuments>((resolve, reject) => {
    arrive = resolve;
    fail = reject;
  });
  const asked = vi.fn(() => documents);
  return { target: { documents: asked }, asked, arrive, fail };
}

describe('prepareShare', () => {
  it('asks for the documents at once, and holds them when they arrive', async () => {
    const slow = slowTarget();
    const prepared = prepareShare(slow.target);
    expect(slow.asked).toHaveBeenCalledTimes(1);
    expect(prepared.settled()).toBeUndefined();
    slow.arrive(DOCS);
    await prepared.documents;
    expect(prepared.settled()).toBe(DOCS);
    expect(prepared.failed()).toBe(false);
  });

  it('remembers a failure, without an unhandled rejection', async () => {
    const slow = slowTarget();
    const prepared = prepareShare(slow.target);
    slow.fail(new Error('Wait for the answer to finish, then share.'));
    await expect(prepared.documents).rejects.toThrow('Wait for the answer');
    expect(prepared.settled()).toBeUndefined();
    expect(prepared.failed()).toBe(true);
  });
});

describe('ShareCache', () => {
  const target = () => ({ documents: vi.fn(async () => DOCS) });

  it('keeps the documents while what is shared stays the same, so every row reuses one fetch', async () => {
    const cache = new ShareCache();
    const t = target();
    const first = cache.get(7, t);
    await first.documents;
    expect(cache.get(7, target())).toBe(first);
    expect(t.documents).toHaveBeenCalledTimes(1);
  });

  it('asks again once the transcript has changed', async () => {
    const cache = new ShareCache();
    const first = cache.get(7, target());
    const next = target();
    expect(cache.get(8, next)).not.toBe(first);
    expect(next.documents).toHaveBeenCalledTimes(1);
  });

  it('asks again after a failure, so a refusal while a turn ran does not stick', async () => {
    const cache = new ShareCache();
    const failing = cache.get(7, { documents: async () => Promise.reject(new Error('busy')) });
    await failing.documents.catch(() => {});
    const next = target();
    expect(cache.get(7, next)).not.toBe(failing);
    expect(next.documents).toHaveBeenCalledTimes(1);
  });
});

describe('runShare', () => {
  it('does what each row says: copies the Markdown, downloads either file, shares the page', async () => {
    const { did, browser } = recorder();
    const prepared = prepareShare({ documents: async () => DOCS });
    await prepared.documents;
    for (const action of ACTIONS) await runShare(action, prepared, browser);
    expect(did).toEqual([
      ['copy', 'the **answer**'],
      ['download', 'a.md'],
      ['download', 'a.html'],
      ['share', 'a.html'],
    ]);
  });

  it('calls the browser before it returns once the documents are here, so the tap still counts', async () => {
    const prepared = prepareShare({ documents: async () => DOCS });
    await prepared.documents;
    for (const action of ACTIONS) {
      const called: unknown[] = [];
      const browser: ShareBrowser = {
        copy: async (text) => void called.push(text),
        download: (file) => void called.push(file),
        share: async (file) => void called.push(file),
      };
      void runShare(action, prepared, browser);
      // No await between the call and this line: the browser was reached synchronously, with the value itself.
      expect(called, action).toEqual([action === 'copyMarkdown' ? DOCS.markdown : expect.objectContaining({})]);
    }
  });

  it('a row chosen before the documents arrive waits for them; a copy still starts inside the tap', async () => {
    const slow = slowTarget();
    const prepared = prepareShare(slow.target);
    const { did, browser } = recorder();
    const copy = vi.fn(browser.copy);
    const copying = runShare('copyMarkdown', prepared, { ...browser, copy });
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy.mock.calls[0][0]).toBeInstanceOf(Promise);
    const sharing = runShare('shareSheet', prepared, browser);
    expect(did).toEqual([]);
    slow.arrive(DOCS);
    await Promise.all([copying, sharing]);
    expect(did).toEqual(
      expect.arrayContaining([
        ['copy', 'the **answer**'],
        ['share', 'a.html'],
      ]),
    );
    expect(did).toHaveLength(2);
  });

  it("fails with the engine's own sentence when the documents could not be made, and saves nothing", async () => {
    const refusal = new Error('This conversation is too large to send to the page whole.');
    for (const action of ACTIONS) {
      const { did, browser } = recorder();
      // A browser reports a failed promised write in its own words; the owner must still read the engine's.
      const copy = async (text: string | Promise<string>) => {
        await Promise.resolve(text).catch(() => {});
        throw new DOMException('Write permission denied.', 'NotAllowedError');
      };
      const prepared = prepareShare({ documents: async () => Promise.reject(refusal) });
      await expect(runShare(action, prepared, { ...browser, copy }), action).rejects.toBe(refusal);
      await prepared.documents.catch(() => {});
      await expect(runShare(action, prepared, { ...browser, copy }), `${action} again`).rejects.toBe(refusal);
      expect(did).toEqual([]);
    }
  });
});

describe('answerTarget', () => {
  const source = { title: 'Sums', model: 'small' };
  const answer = 'It is **4**.\n\n<script>alert(1)</script>';
  const target = answerTarget(answer, source, () => DATE);

  it('copies the answer as it was written', async () => {
    expect((await target.documents()).markdown).toBe(answer);
  });

  it("makes the files /copy html makes: that answer only, under the conversation's title", async () => {
    const { htmlFile, markdownFile } = await target.documents();
    expect(htmlFile).toEqual(answerFile(answer, source, 'html', DATE));
    expect(htmlFile.name).toMatch(/^quail-[\d-]+\.html$/);
    expect(htmlFile.mime).toBe('text/html');
    expect(htmlFile.text).toBe(
      shareDocument([{ role: 'assistant', content: answer }], {
        format: 'html',
        title: 'Sums',
        model: 'small',
        date: DATE,
      }),
    );
    expect(htmlFile.text).not.toContain('<script>');
    expect(markdownFile).toEqual(answerFile(answer, source, 'markdown', DATE));
  });

  it('titles the page of an untitled conversation as the terminal does', async () => {
    const { htmlFile } = await answerTarget('Hi.', { title: null }, () => DATE).documents();
    expect(htmlFile.text).toContain('<title>quail answer</title>');
  });
});

describe('conversationTarget', () => {
  const reply = (format: string): Record<string, unknown> =>
    format === 'html'
      ? { name: 'quail-2026-12-13-09-30.html', mime: 'text/html', text: '<!doctype html>' }
      : { name: 'quail-2026-12-13-09-30.md', mime: 'text/markdown', text: '# Sums' };

  it('asks the engine for both documents of the conversation it shows', async () => {
    const request = vi.fn(async (_method: string, params: { format: string }) => reply(params.format));
    const docs = await conversationTarget(request, 's1').documents();
    expect(docs.markdown).toBe('# Sums');
    expect(docs.markdownFile.name).toBe('quail-2026-12-13-09-30.md');
    expect(docs.htmlFile.text).toBe('<!doctype html>');
    expect(request.mock.calls).toEqual([
      ['session.share', { sessionId: 's1', format: 'markdown' }],
      ['session.share', { sessionId: 's1', format: 'html' }],
    ]);
  });

  it("passes on the engine's refusal as it is", async () => {
    const target = conversationTarget(async () => Promise.reject(new Error('This conversation is too large')), 's1');
    await expect(target.documents()).rejects.toThrow('This conversation is too large');
  });
});

describe('engineFile', () => {
  const good = { name: 'quail-2026-12-13-09-30.html', mime: 'text/html', text: '<!doctype html>' };

  it('takes a document of the format asked for', () => {
    expect(engineFile({ ...good, extra: 1 }, 'html')).toEqual(good);
  });

  it('refuses anything else, never saving it as it came', () => {
    const bad: Record<string, unknown>[] = [
      {},
      { ...good, text: undefined },
      { ...good, text: 7 },
      { ...good, mime: 'text/markdown' },
      { ...good, mime: 'application/x-msdownload' },
      { ...good, name: '../../.zshrc.html' },
      { ...good, name: 'a/b.html' },
      { ...good, name: '.html' },
      { ...good, name: 'quail.html.exe' },
      { ...good, name: 'quail.md' },
      { ...good, name: 7 },
    ];
    for (const result of bad)
      expect(() => engineFile(result, 'html'), JSON.stringify(result)).toThrow(/could not read. Reload the page/);
  });
});

describe('savedFile', () => {
  const file = (effect: { name?: string; mime?: string }): Omit<SharedFile, 'text'> => {
    const { name, mime } = savedFile({ ...effect, text: 'x' });
    return { name, mime };
  };

  it('saves /export html as a web page under its own name', () => {
    expect(file({ name: 'quail-2026-12-13-09-30.html', mime: 'text/html' })).toEqual({
      name: 'quail-2026-12-13-09-30.html',
      mime: 'text/html',
    });
  });

  it('saves Markdown when the effect names no type, as before', () => {
    expect(file({ name: 'notes.md' })).toEqual({ name: 'notes.md', mime: 'text/markdown' });
    expect(file({})).toEqual({ name: 'quail.md', mime: 'text/markdown' });
  });

  it('names a nameless page quail.html', () => {
    expect(file({ mime: 'text/html' })).toEqual({ name: 'quail.html', mime: 'text/html' });
  });

  it('keeps only the last part of a path, since a download has no folders', () => {
    expect(file({ name: 'out/my notes.html', mime: 'text/html' }).name).toBe('my notes.html');
    expect(file({ name: '~/notes.md' }).name).toBe('notes.md');
    expect(file({ name: 'out/', mime: 'text/html' }).name).toBe('quail.html');
  });

  it('keeps an emoji made of several whole, and still takes out what could disguise the name', () => {
    expect(file({ name: '👩\u200D💻 notes.md' }).name).toBe('👩\u200D💻 notes.md');
    expect(file({ name: 'notes\u202Egpj\u200B.md' }).name).toBe('notesgpj.md');
  });

  it('saves a type it does not share as plain text, never as a page', () => {
    expect(file({ name: 'x.svg', mime: 'image/svg+xml' })).toEqual({ name: 'x.svg.txt', mime: 'text/plain' });
    expect(file({ name: 'x', mime: '' })).toEqual({ name: 'x', mime: 'text/plain' });
  });

  it.each([
    // name, type sent, name saved, type saved
    ['x.html', 'image/svg+xml', 'x.html.txt', 'text/plain'],
    ['a.html', 'text/markdown', 'a.html.md', 'text/markdown'],
    ['a.HTM', undefined, 'a.HTM.md', 'text/markdown'],
    ['a.xhtml', 'text/markdown', 'a.xhtml.md', 'text/markdown'],
    ['a.md', 'text/html', 'a.md.html', 'text/html'],
    ['a.htm', 'text/html', 'a.htm.html', 'text/html'],
    ['a.HTML', 'text/html', 'a.HTML', 'text/html'],
    ['a\0b\r\n.md', 'text/markdown', 'ab.md', 'text/markdown'],
    ['\u202Egpj.html', 'text/markdown', 'gpj.html.md', 'text/markdown'],
    ['notes\u202Elmth.md', 'text/html', 'noteslmth.md.html', 'text/html'],
    ['...', 'text/markdown', 'quail.md', 'text/markdown'],
    ['..', 'text/html', 'quail.html', 'text/html'],
    ['\u200B', 'text/html', 'quail.html', 'text/html'],
    ['', undefined, 'quail.md', 'text/markdown'],
  ])('makes the name %j agree with the type %j: %j', (name, mime, savedName, savedMime) => {
    expect(file({ name, mime })).toEqual({ name: savedName, mime: savedMime });
  });
});

describe('copyText', () => {
  afterEach(() => vi.unstubAllGlobals());
  const denied = new DOMException("Failed to execute 'writeText' on 'Clipboard': Write permission denied.");
  /** A clipboard that refuses, once it has the text, as Chromium's does without the permission. */
  const refusing = {
    writeText: async () => {
      throw denied;
    },
    write: async ([item]: { data: Promise<unknown> }[]) => {
      await item.data;
      throw denied;
    },
  };
  class Item {
    data: Promise<unknown>;
    constructor(of: Record<string, Promise<unknown>>) {
      this.data = of['text/plain'];
    }
  }

  it.each([
    ['text already here', () => 'hello'],
    ['text on its way', () => Promise.resolve('hello')],
  ])('says in plain words that the browser refused %s, and what to do', async (_name, text) => {
    vi.stubGlobal('navigator', { clipboard: refusing });
    vi.stubGlobal('ClipboardItem', Item);
    await expect(copyText(text())).rejects.toThrow(COPY_NOT_ALLOWED);
    vi.stubGlobal('navigator', {});
    await expect(copyText(text())).rejects.toThrow(COPY_NOT_ALLOWED);
  });

  it("keeps the engine's words when the text never came", async () => {
    vi.stubGlobal('navigator', { clipboard: refusing });
    vi.stubGlobal('ClipboardItem', Item);
    await expect(copyText(Promise.reject(new Error('This conversation is too large.')))).rejects.toThrow(
      'This conversation is too large.',
    );
  });
});

describe('shareFile', () => {
  afterEach(() => vi.unstubAllGlobals());
  const share = (refusal: Error) => {
    vi.stubGlobal('navigator', { share: async () => Promise.reject(refusal) });
    return shareFile({ name: 'a.html', mime: 'text/html', text: '<p>a</p>' });
  };

  it('says in plain words that the browser would not open its share sheet, but not when the owner closed it', async () => {
    const refusal = new DOMException("Failed to execute 'share' on 'Navigator': Must be handling a user gesture.");
    await expect(share(refusal)).rejects.toThrow(SHARE_NOT_OPENED);
    const closed = new DOMException('Share canceled', 'AbortError');
    await expect(share(closed)).rejects.toBe(closed);
  });
});

describe('isShareCancel and shareLabel', () => {
  it('tells closing the share sheet from a failure', () => {
    expect(isShareCancel(Object.assign(new Error('cancelled'), { name: 'AbortError' }))).toBe(true);
    expect(isShareCancel(new Error('no'))).toBe(false);
    expect(isShareCancel('AbortError')).toBe(false);
  });

  it('names the button for what it shares, or says why it cannot yet', () => {
    expect(shareLabel('answer')).toBe('Share this answer');
    expect(shareLabel('conversation')).toBe('Share this conversation');
    expect(shareLabel('conversation', true)).toBe('Wait for the answer to finish, then share.');
  });

  it('says Copied to a screen reader after a copy, and nothing otherwise', () => {
    expect(shareAnnouncement(true)).toBe('Copied');
    expect(shareAnnouncement(false)).toBe('');
  });
});

describe('ShareMenu', () => {
  const menu = (props: Partial<Parameters<typeof ShareMenu>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(ShareMenu, {
        what: 'conversation',
        target: answerTarget('Hi.', {}),
        version: 1,
        onError: () => {},
        ...props,
      }),
    );

  it('is one labelled button that opens a menu, reachable by keyboard', () => {
    const out = menu({ what: 'answer' });
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out).toMatch(/<button[^>]*aria-label="Share this answer"/);
    expect(out).toMatch(/<button[^>]*aria-haspopup="menu"/);
    expect(out).toMatch(/<button[^>]*aria-expanded="false"/);
    expect(out).not.toMatch(/tabindex="-1"/);
    expect(out).not.toMatch(/<button[^>]*disabled/);
  });

  it('has a polite live region for Copied, empty until a copy', () => {
    expect(menu()).toContain('<span class="sr-only" role="status" aria-live="polite"></span>');
  });

  it('is disabled while a turn runs, and says to wait for the answer', () => {
    const out = menu({ busy: true });
    expect(out).toMatch(/<button[^>]*aria-label="Wait for the answer to finish, then share\."/);
    expect(out).toMatch(/<button[^>]*(disabled|aria-disabled="true")/);
  });

  it('asks for nothing until its menu opens', () => {
    const documents = vi.fn(async () => DOCS);
    menu({ target: { documents } });
    expect(documents).not.toHaveBeenCalled();
  });
});
