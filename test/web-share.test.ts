import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { answerFile, shareDocument } from '../src/interaction/share';
import {
  answerTarget,
  canShareFiles,
  conversationTarget,
  engineFile,
  isShareCancel,
  runShare,
  type ShareBrowser,
  type SharedFile,
  type ShareTarget,
  savedFile,
  shareItems,
  shareLabel,
} from '../web/src/share';
import { ShareMenu } from '../web/src/views/ShareMenu';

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

describe('runShare', () => {
  const target: ShareTarget = {
    markdown: async () => 'the **answer**',
    file: async (format) => ({ name: `a.${format}`, mime: 'x', text: '' }),
  };

  it('does what each row says: copies the Markdown, downloads either file, shares the page', async () => {
    const { did, browser } = recorder();
    for (const action of ['copyMarkdown', 'downloadMarkdown', 'downloadHtml', 'shareSheet'] as const)
      await runShare(action, target, browser);
    expect(did).toEqual([
      ['copy', 'the **answer**'],
      ['download', 'a.markdown'],
      ['download', 'a.html'],
      ['share', 'a.html'],
    ]);
  });

  it('starts the copy before the text has arrived, so the write happens inside the click', () => {
    const copy = vi.fn(async (_text: Promise<string>) => {});
    void runShare(
      'copyMarkdown',
      { ...target, markdown: () => new Promise(() => {}) },
      { ...recorder().browser, copy },
    );
    expect(copy).toHaveBeenCalledTimes(1);
  });

  it('fails when the document could not be made, and saves nothing', async () => {
    const { did, browser } = recorder();
    const failing: ShareTarget = { ...target, file: async () => Promise.reject(new Error('too large')) };
    await expect(runShare('downloadHtml', failing, browser)).rejects.toThrow('too large');
    expect(did).toEqual([]);
  });
});

describe('answerTarget', () => {
  const source = { title: 'Sums', model: 'small' };
  const target = answerTarget('It is **4**.\n\n<script>alert(1)</script>', source, () => DATE);

  it('copies the answer as it was written', async () => {
    expect(await target.markdown()).toBe('It is **4**.\n\n<script>alert(1)</script>');
  });

  it("makes the files /copy html makes: that answer only, under the conversation's title", async () => {
    const page = await target.file('html');
    expect(page).toEqual(answerFile('It is **4**.\n\n<script>alert(1)</script>', source, 'html', DATE));
    expect(page.name).toMatch(/^quail-[\d-]+\.html$/);
    expect(page.mime).toBe('text/html');
    expect(page.text).toBe(
      shareDocument([{ role: 'assistant', content: 'It is **4**.\n\n<script>alert(1)</script>' }], {
        format: 'html',
        title: 'Sums',
        model: 'small',
        date: DATE,
      }),
    );
    expect(page.text).not.toContain('<script>');
    expect((await target.file('markdown')).name).toMatch(/\.md$/);
  });

  it('titles the page of an untitled conversation as the terminal does', async () => {
    const page = await answerTarget('Hi.', { title: null }, () => DATE).file('html');
    expect(page.text).toContain('<title>quail answer</title>');
  });
});

describe('conversationTarget', () => {
  const reply = (format: string): Record<string, unknown> =>
    format === 'html'
      ? { name: 'quail-2026-12-13-09-30.html', mime: 'text/html', text: '<!doctype html>' }
      : { name: 'quail-2026-12-13-09-30.md', mime: 'text/markdown', text: '# Sums' };

  it('asks the engine for the conversation it shows, in the format the row needs', async () => {
    const request = vi.fn(async (_method: string, params: { format: string }) => reply(params.format));
    const target = conversationTarget(request, 's1');
    expect(await target.markdown()).toBe('# Sums');
    expect((await target.file('html')).text).toBe('<!doctype html>');
    expect(request.mock.calls).toEqual([
      ['session.share', { sessionId: 's1', format: 'markdown' }],
      ['session.share', { sessionId: 's1', format: 'html' }],
    ]);
  });

  it("passes on the engine's refusal as it is", async () => {
    const target = conversationTarget(async () => Promise.reject(new Error('This conversation is too large')), 's1');
    await expect(target.file('html')).rejects.toThrow('This conversation is too large');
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
    expect(file({ name: '..' }).name).toBe('quail.md');
  });

  it('saves a type it does not share as plain text, never as a page', () => {
    expect(file({ name: 'x.svg', mime: 'image/svg+xml' }).mime).toBe('text/plain');
    expect(file({ name: 'x', mime: '' }).mime).toBe('text/plain');
  });
});

describe('isShareCancel and shareLabel', () => {
  it('tells closing the share sheet from a failure', () => {
    expect(isShareCancel(Object.assign(new Error('cancelled'), { name: 'AbortError' }))).toBe(true);
    expect(isShareCancel(new Error('no'))).toBe(false);
    expect(isShareCancel('AbortError')).toBe(false);
  });

  it('names the button for what it shares, and says Copied after a copy', () => {
    expect(shareLabel('answer', false)).toBe('Share this answer');
    expect(shareLabel('conversation', false)).toBe('Share this conversation');
    expect(shareLabel('answer', true)).toBe('Copied');
  });
});

describe('ShareMenu', () => {
  it('is one labelled button that opens a menu, reachable by keyboard', () => {
    const target = answerTarget('Hi.', {});
    const out = renderToStaticMarkup(createElement(ShareMenu, { what: 'answer', target, onError: () => {} }));
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out).toMatch(/<button[^>]*aria-label="Share this answer"/);
    expect(out).toMatch(/<button[^>]*aria-haspopup="menu"/);
    expect(out).toMatch(/<button[^>]*aria-expanded="false"/);
    expect(out).not.toMatch(/tabindex="-1"/);
  });
});
