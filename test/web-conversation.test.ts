import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection, Unsure } from '../web/src/connection';
import { applyFrame, type Conversations, emptyConversation } from '../web/src/store';
import { conversationHeading, watchScroll } from '../web/src/topbar';
import { Conversation } from '../web/src/views/Conversation';
import { ASTRYX_CORE, declared, decls } from './css';

const connection = {
  onEvent: () => () => {},
  request: () => new Promise(() => {}),
  engineVersion: '0.4.0',
} as unknown as Connection;

/** The conversation page for a state, rendered once as the server would. */
const page = (state: ReturnType<typeof emptyConversation>) => {
  const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
  return renderToStaticMarkup(createElement(Conversation, { connection, conversations, sessionId: 's' }));
};

/** The same, for a conversation the page has stopped hearing from. */
const stoppedPage = (state: ReturnType<typeof emptyConversation>, message: string) => {
  const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
  return renderToStaticMarkup(
    createElement(Conversation, { connection, conversations, sessionId: 's', stopped: { message } }),
  );
};

const frame = (seq: number, body: object) =>
  ({ kind: 'event', sessionId: 's', seq, ...body }) as unknown as Parameters<typeof applyFrame>[1];

/** A conversation with one message in it, on the status given. */
const asked = (status: Parameters<typeof emptyConversation>[0]) =>
  applyFrame(
    emptyConversation(status),
    frame(1, { controller: { kind: 'turn.started', turnId: 't1', input: 'What is a covey?' } }),
    0,
  );

describe('a conversation the page stopped hearing from', () => {
  it('keeps the transcript and says why by the message box, once', () => {
    const out = stoppedPage(asked({ mode: 'chat' }), 'It stopped trying.');
    expect(out).toContain('What is a covey?');
    expect(out.split('It stopped trying.')).toHaveLength(2);
    expect(out).toContain('Try again');
    expect(page(asked({ mode: 'chat' }))).not.toContain('Try again');
  });
});

describe('a message the page cannot say arrived', () => {
  const draw = (unsure: Unsure[]) => {
    const state = asked({ mode: 'chat' });
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    return renderToStaticMarkup(createElement(Conversation, { connection, conversations, sessionId: 's', unsure }));
  };

  it('is shown by the message box with what happens to it, so it is not typed again', () => {
    const out = draw([{ text: 'buy milk', sent: true }]);
    expect(out).toContain('buy milk');
    expect(out).toContain(
      'Checking whether your last message arrived. If it didn’t, or Quail can’t tell, it comes back here.',
    );
  });

  it('waits for the connection when it was written while offline', () => {
    const out = draw([
      { text: 'buy milk', sent: false },
      { text: `and ${'eggs '.repeat(200)}`, sent: false },
    ]);
    expect(out).toContain(
      'Your messages go when Quail is connected again. Any that can’t be sent will come back here.',
    );
    expect(out).toContain('buy milk');
    // A long one is cut: the line is a reminder, not the message.
    expect(out.match(/eggs/g)?.length).toBeLessThan(60);
  });

  it('is not said to be checked when it was only written while offline', () => {
    const out = draw([
      { text: 'buy milk', sent: true },
      { text: 'and eggs', sent: false },
    ]);
    const [checking, waiting] = out.split('Your message goes when Quail is connected again.');
    expect(checking).toContain('Checking whether your last message arrived.');
    expect(checking).toContain('buy milk');
    expect(checking).not.toContain('and eggs');
    expect(waiting).toContain('and eggs');
  });

  it('says of several that any that did not arrive will come back', () => {
    const out = draw([
      { text: 'buy milk', sent: true },
      { text: 'and eggs', sent: true },
    ]);
    expect(out).toContain(
      'Checking whether your last messages arrived. Any that didn’t arrive, or that Quail can’t tell about, will come back here.',
    );
  });

  it('shows a Stop that waits for the connection, once however often it was pressed', () => {
    const waits = 'Your Stop reaches Quail when it is connected again.';
    const out = draw([
      { stop: true, sent: true },
      { stop: true, sent: false },
    ]);
    expect(out.split(waits)).toHaveLength(2);
    expect(out).not.toMatch(/Checking whether|Your message/);
    expect(draw([{ text: 'buy milk', sent: true }])).not.toContain(waits);
  });

  it('says nothing otherwise', () => {
    expect(draw([])).not.toMatch(/Checking whether|connected again/);
  });
});

/** The corner's row: from its start to the conversation under it. */
const corner = (out: string) => /<div class="chat-corner">(.*?)<div class="conversation"[^>]*>/.exec(out)?.[1] ?? '';

describe("the conversation's heading", () => {
  it('is its title, or what the sidebar calls an untitled one', () => {
    expect(conversationHeading({ title: 'Bench slower since Tuesday', mode: 'chat' }).title).toBe(
      'Bench slower since Tuesday',
    );
    for (const title of [null, undefined, '', '   ']) {
      expect(conversationHeading({ title, mode: 'chat' }).title, String(title)).toBe('Untitled conversation');
    }
    expect(conversationHeading({ title: '  Trimmed  ', mode: 'chat' }).title).toBe('Trimmed');
  });

  it("starts from its project's folder, by its last part, in the modes that work in one", () => {
    expect(conversationHeading({ mode: 'code', cwd: '/Users/me/source/quail' }).folder).toBe('quail');
    expect(conversationHeading({ mode: 'work', cwd: '/Users/me/notes/' }).folder).toBe('notes');
    // A chat or a question has no project: the folder it runs in says nothing about it.
    expect(conversationHeading({ mode: 'chat', cwd: '/Users/me/.local/share/quail/projects' }).folder).toBeUndefined();
    expect(conversationHeading({ mode: 'ask', cwd: '/srv' }).folder).toBeUndefined();
    expect(conversationHeading({ mode: 'code' }).folder).toBeUndefined();
  });

  it('leaves the mode out: the composer’s mode chip shows it', () => {
    expect(conversationHeading({ title: 'Fix it', mode: 'code', cwd: '/src/quail' })).toEqual({
      folder: 'quail',
      title: 'Fix it',
    });
    expect(conversationHeading({ title: 'Fix it', mode: 'chat' })).toEqual({ title: 'Fix it' });
  });
});

describe("the conversation's top bar", () => {
  it('names the conversation at its left as a path, the folder then the title, before the corner’s controls', () => {
    // The slash is drawn only: a screen reader reads the heading as "quail Bench slower since Tuesday".
    const out = corner(page(asked({ title: 'Bench slower since Tuesday', mode: 'code', cwd: '/src/quail' })));
    expect(out).toMatch(
      /<div class="chat-heading"><h1 class="chat-title"><span class="chat-folder">quail<\/span> <span class="chat-slash" aria-hidden="true">\/<\/span> <span class="chat-name">Bench slower since Tuesday<\/span><\/h1><\/div>/,
    );
    expect(out).not.toContain('chat-facts');
    expect(out.indexOf('chat-heading')).toBeLessThan(out.indexOf('share-button'));
    expect(out).not.toContain('pixel-egg');
  });

  it('starts with Back and Forward, before the title, both off on the first page of a tab', () => {
    const out = corner(page(asked({ title: 'Bench slower since Tuesday', mode: 'code', cwd: '/src/quail' })));
    const back = out.indexOf('aria-label="Back"');
    const forward = out.indexOf('aria-label="Forward"');
    expect(back).toBeGreaterThanOrEqual(0);
    expect(back).toBeLessThan(forward);
    expect(forward).toBeLessThan(out.indexOf('chat-heading'));
    const tag = (label: string) => /<button[^>]*>/.exec(out.slice(out.lastIndexOf('<button', out.indexOf(label))))?.[0];
    expect(tag('aria-label="Back"')).toContain('aria-disabled="true"');
    expect(tag('aria-label="Forward"')).toContain('aria-disabled="true"');
  });

  it('shows the title alone where there is no folder, and calls an untitled conversation what the sidebar does', () => {
    const out = corner(page(emptyConversation({ mode: 'chat' })));
    expect(out).toContain(
      '<div class="chat-heading"><h1 class="chat-title"><span class="chat-name">Untitled conversation</span></h1></div>',
    );
    expect(out).not.toContain('chat-folder');
    expect(out).not.toContain('chat-slash');
  });
});

describe('the fade under the top bar', () => {
  /** A scrolling transcript and the conversation around it, as much of each as the watch uses. */
  const parts = () => {
    const listeners = new Map<string, () => void>();
    const scroller = {
      scrollTop: 0,
      addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const marks = new Set<string>();
    const host = {
      setAttribute: (name: string) => marks.add(name),
      removeAttribute: (name: string) => marks.delete(name),
    };
    const scrollTo = (top: number) => {
      scroller.scrollTop = top;
      listeners.get('scroll')?.();
    };
    return { scroller, host, marks, listeners, scrollTo };
  };

  it('shows only once the transcript is scrolled down, so the first message is never under it at rest', () => {
    const p = parts();
    const stop = watchScroll(p.host, p.scroller);
    expect(p.marks.has('data-scrolled')).toBe(false);
    p.scrollTo(1);
    expect(p.marks.has('data-scrolled')).toBe(true);
    p.scrollTo(640);
    expect(p.marks.has('data-scrolled')).toBe(true);
    p.scrollTo(0);
    expect(p.marks.has('data-scrolled')).toBe(false);
    stop();
    expect(p.listeners.size).toBe(0);
  });

  it('shows at once for a conversation opened already scrolled to its end', () => {
    const p = parts();
    p.scroller.scrollTop = 900;
    watchScroll(p.host, p.scroller);
    expect(p.marks.has('data-scrolled')).toBe(true);
  });
});

describe('a pending approval', () => {
  /** A conversation whose turn asked for approval of each command given, the first `answered` answered. */
  const asking = (commands: string[], answered = 0, over: { auto?: boolean; reason?: string } = {}) => {
    let state = asked({ mode: 'code', cwd: '/src/quail', auto: over.auto ?? false });
    commands.forEach((command, i) => {
      state = applyFrame(
        state,
        frame(2 + i, {
          controller: {
            kind: 'approval.requested',
            decisionId: `d${i}`,
            tool: 'run_command',
            label: command,
            command,
            risk: 'exec',
            reason: over.reason,
            choices: ['yes', 'edit', 'feedback', 'no'],
          },
        }),
        0,
      );
    });
    for (let i = 0; i < answered; i++) {
      state = applyFrame(
        state,
        frame(10 + i, { controller: { kind: 'approval.answered', decisionId: `d${i}`, answer: 'yes' } }),
        0,
      );
    }
    return page(state);
  };
  /** The transcript's list, and the dock from its start to the composer. */
  const transcript = (out: string) => /<ol class="transcript"[^>]*>(.*?)<\/ol>/s.exec(out)?.[1] ?? '';
  const dock = (out: string) => /<div class="dock">(.*?)<div class="composer"/s.exec(out)?.[1] ?? '';
  const commands = (html: string) =>
    [...html.matchAll(/<pre class="approval-preview">([^<]*)<\/pre>/g)].map((m) => m[1]);

  it('docks on top of the composer, directly above it, and is not drawn in the transcript', () => {
    const out = asking(['npm test']);
    expect(commands(dock(out))).toEqual(['npm test']);
    expect(commands(transcript(out))).toEqual([]);
    // The card is the last thing before the composer, so the two meet.
    expect(dock(out)).toMatch(/<div class="approval-dock"[^>]*>.*<\/section><\/div>$/s);
    // It is marked as scrolling on its own, so a wheel it takes does not stop the transcript following its end.
    expect(dock(out)).toContain('<div class="approval-dock" data-own-scroll="">');
  });

  it('once answered, shows in the transcript where the call was, and leaves the dock', () => {
    const out = asking(['npm test'], 1);
    expect(commands(transcript(out))).toEqual(['npm test']);
    expect(transcript(out)).toContain('Allowed');
    expect(dock(out)).not.toContain('approval');
  });

  it('says it asks even in auto mode while the conversation has auto on, and only then', () => {
    const reason = 'deletes files';
    expect(dock(asking(['rm x'], 0, { auto: true, reason }))).toContain('Needs your OK even in auto mode: deletes');
    expect(dock(asking(['rm x'], 0, { auto: false, reason }))).toContain('Needs your OK: deletes files.');
  });

  it('docks every one waiting in order, the newest nearest the composer, which alone names the keys', () => {
    const out = asking(['npm test', 'npm run lint', 'git push'], 1);
    expect(commands(dock(out))).toEqual(['npm run lint', 'git push']);
    expect(commands(transcript(out))).toEqual(['npm test']);
    const cards = dock(out).split('<section').slice(1);
    expect(cards.map((c) => c.includes('approval-key'))).toEqual([false, true]);
  });
});

describe('the floating composer', () => {
  /** The classes of each element open where `needle` starts in `markup`, outermost first. */
  const ancestors = (markup: string, needle: string): string[][] => {
    const open: string[][] = [];
    const before = markup.slice(0, markup.indexOf(needle));
    for (const [, close, tag, attrs, self] of before.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g)) {
      if (close) open.pop();
      else if (!self && !['input', 'br', 'img', 'hr', 'meta', 'link', 'source', 'wbr'].includes(tag)) {
        open.push(/class="([^"]*)"/.exec(attrs)?.[1].split(' ') ?? []);
      }
    }
    return open;
  };
  /** What Astryx's stylesheet sets on an element of these classes at rest: their plain rules, no states. */
  const styled = (classes: string[] = []) =>
    Object.fromEntries(
      classes.flatMap((name) =>
        [...ASTRYX_CORE.matchAll(new RegExp(`\\.${name}(?::not\\(#\\\\#\\))*\\{([^}]*)\\}`, 'g'))].flatMap((m) =>
          decls(m[1]),
        ),
      ),
    );

  it('lets the transcript scroll under it and still brings the last line above it', () => {
    // ChatLayout scrolls itself and keeps its dock (the composer and what docks on it) in the flow after the
    // messages, stuck to the bottom: the lines scroll under the composer while the reader is up in them, and at the
    // end the dock's own height is the room that leaves the last line above it. Fixed, out of the flow, the room would
    // be a measured padding instead.
    const out = page(asked({ mode: 'code' }));
    const around = ancestors(out, '<div class="dock"');
    const layout = around.findIndex((classes) => classes.includes('astryx-chat-layout'));
    expect(layout).toBeGreaterThan(-1);
    expect(styled(around[layout])).toMatchObject({ 'overflow-y': 'auto' });
    // The dock's holder, the layout's child, is the first box between them that is placed at all.
    const holder = around.slice(layout + 1).find((classes) => styled(classes).position);
    expect(holder).toBe(around[layout + 1]);
    expect(styled(holder)).toMatchObject({ position: 'sticky', bottom: '0' });
    // After the messages, in the same scroller.
    expect(out.indexOf('class="transcript"')).toBeLessThan(out.indexOf('<div class="dock"'));
    expect(ancestors(out, 'class="transcript"')).toContainEqual(around[layout]);
  });

  it("holds the transcript in .chat-messages, whose items keep the dock's room under them, and the dock outside it", () => {
    // app.css gives every item in .chat-messages the dock's measured height as scroll-margin, so focus scrolls an
    // item clear of the floating composer. The dock's own controls are outside it: they are always in view.
    const out = page(asked({ mode: 'code' }));
    expect(ancestors(out, 'class="transcript"').some((classes) => classes.includes('chat-messages'))).toBe(true);
    expect(ancestors(out, '<div class="dock"').some((classes) => classes.includes('chat-messages'))).toBe(false);
    expect(declared('.conversation .chat-messages *', 'scroll-margin-block-end')).toContain('var(--quail-dock-height');
  });
});

describe('the jump to the latest line', () => {
  /** The jump's own markup: its wrapper, up to the end of its pill. */
  const jump = (out: string) =>
    /<div class="[^"]*\bjump-latest\b[^"]*">.*?<\/button><\/div><\/div>/.exec(out)?.[0] ?? '';

  it('is a pill named "Jump to latest", which Astryx keeps out of reach while the reader is at the end', () => {
    const out = jump(page(asked({ mode: 'code' })));
    expect(out).toContain('aria-label="Jump to latest"');
    expect(out).toContain('>Jump to latest<');
    // A page starts at the end, following: the pill is inert, so neither a press nor Tab reaches it.
    expect(out).toMatch(/<div inert="" class="astryx-chat-layout-scroll-button/);
  });

  it('comes before the dock in the page, so Tab reaches it on the way to the composer', () => {
    const out = page(asked({ mode: 'code' }));
    expect(out.indexOf('jump-latest')).toBeGreaterThan(-1);
    expect(out.indexOf('jump-latest')).toBeLessThan(out.indexOf('<div class="dock"'));
  });
});
