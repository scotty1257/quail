import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { vi } from 'vitest';
import type { ElementFacts, PageLine } from '../src/browser/inpage';
import { realTempDir } from './helpers';

/** A line of a page, with what quail's script would say of the element when it is about to act on it. */
export type FakeLine = PageLine & Partial<Omit<ElementFacts, 'role' | 'name'>>;

/** What a page does: when an element is clicked (`on`), or in between, at the test's word (FakeChrome.does). */
export interface FakeAct {
  dialog?: string;
  /** The page goes to another address. */
  goto?: string;
  /** The frame with this element number goes to the address `to`. */
  gotoFrame?: number;
  to?: string;
  /** It opens a window. */
  open?: string;
  lines?: FakeLine[];
  focus?: number;
}

export interface FakePage {
  title?: string;
  lines?: FakeLine[];
  /** The frames in it: the number of the frame's line, and its address. */
  frames?: { id: number; url: string }[];
  /** What a click on an element does, by its number, and Return in a field (`enter`). */
  on?: Record<string, FakeAct>;
  /** The number of the element with the focus. */
  focus?: number;
  errors?: string[];
  redirect?: string;
  download?: string;
  /** The server never answers. */
  silent?: boolean;
  /** It never stops loading. */
  busy?: boolean;
  /** This frame slides under the pointer as the button goes down. */
  slides?: boolean;
  /** The focus moves to this element right after quail asked where it is. */
  steals?: number;
  scrolls?: boolean;
  status?: number;
  /** The address the page came from. */
  ip?: string;
}

export interface FakeChrome {
  /** What quail sent so far, by method. */
  sent(method?: string): { method: string; params: Record<string, unknown> }[];
  /** The input events that arrived in a page: the address of the frame, and what was clicked or pressed there. */
  landed(): { url: string; act: { click?: number; key?: string } }[];
  /** Has the newest page do something between two calls. */
  does(act: FakeAct & { crash?: boolean; close?: boolean }): Promise<void>;
  /** Whether a request the newest page makes goes out; `unknown`: from a worker, whose page Chrome doesn't name. */
  lets(url: string, o?: { headers?: Record<string, string>; unknown?: boolean }): Promise<boolean>;
  /** The program quail starts. */
  bin: string;
}

const text = (words: string): FakeLine => ({ kind: 'text', text: words });
const control = (id: number, role: string, name: string, more: Partial<FakeLine> = {}): FakeLine => ({
  kind: 'control',
  id,
  role,
  text: name,
  ...more,
});
/** The parts of a page, as quail's script lists them. */
export const page = {
  text,
  button: (id: number, name: string, more?: Partial<FakeLine>) => control(id, 'button', name, more),
  field: (id: number, name: string, more?: Partial<FakeLine>) => control(id, 'text field', name, more),
  control,
  frame: (id: number): FakeLine => ({ kind: 'frame', id, text: '' }),
};

/**
 * Points quail at a stand-in for Chrome (test/fake-chrome-process.mjs) with these pages, by address, and at a data folder of
 * its own. Undo with vi.unstubAllEnvs.
 */
export function fakeChrome(pages: Record<string, FakePage>): FakeChrome {
  const folder = realTempDir('chrome');
  const whole = Object.entries(pages).map(([url, p]) => [url, { ...p, lines: p.lines ?? [] }]);
  writeFileSync(join(folder, 'pages.json'), JSON.stringify(Object.fromEntries(whole)));
  const bin = join(folder, 'chrome');
  const script = resolve(import.meta.dirname, 'fake-chrome-process.mjs');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}' '${folder}' "$@"\n`);
  chmodSync(bin, 0o755);
  vi.stubEnv('QUAIL_CHROME_BIN', bin);
  vi.stubEnv('QUAIL_DATA_DIR', join(folder, 'quail'));
  const read = (name: string) =>
    existsSync(join(folder, name))
      ? readFileSync(join(folder, name), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  const tell = (what: object) => post(join(folder, 'hand'), JSON.stringify(what));
  return {
    bin,
    sent: (method) => read('sent').filter((s) => method === undefined || s.method === method),
    landed: () => read('landed'),
    does: async (act) => void (await tell(act)),
    lets: async (url, o = {}) => !JSON.parse(await tell({ request: { url, ...o } })).stopped,
  };
}

function post(socketPath: string, body: string): Promise<string> {
  return new Promise((done) => {
    const q = request({ socketPath, method: 'POST' }, (r) => {
      let answer = '';
      r.on('data', (chunk) => {
        answer += chunk;
      });
      r.on('end', () => done(answer));
    });
    // It crashes when it is told to, before it can answer.
    q.on('error', () => done('{}'));
    q.end(body);
  });
}
