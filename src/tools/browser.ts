import { z } from 'zod';
import {
  addressToOpen,
  BROWSER_ACTIONS,
  type Browser,
  type BrowserAction,
  type BrowserCall,
  BrowserError,
} from '../browser';
import { onlyMoves } from '../screen';
import { defineTool, givenNumber, type Risk, type ToolDef, type ToolResult, traitsFor } from './registry';
import { returns, typedText } from './screen';

/** The tool's name. */
export const BROWSER_TOOL = 'browser';

/** Actions that run without asking. A page notices that it scrolls, so the egress guard counts that (Browser.sendsTo). */
const LOOKS: ReadonlySet<string> = new Set<BrowserAction>(['look', 'scroll', 'console', 'screenshot', 'close']);
/** Actions that read what the others change. */
const REREADS: ReadonlySet<string> = new Set<BrowserAction>(['look', 'console', 'screenshot']);

/**
 * The risk of one call. Opening a page is a network read, as fetch_url is; so is input, which makes the page send what
 * it likes, and the egress guard asks about both once a secret was read.
 */
export const browserRisk = (a: { action: string }): Risk => (LOOKS.has(a.action) ? 'safe' : 'network');

/**
 * Drops arguments a model fills in for form's sake: an element number of 0 or less names none, and in an action that
 * takes none any number does.
 */
export function fixBrowserArgs(a: BrowserCall): BrowserCall {
  const { element, ...rest } = a;
  const used = a.action === 'click' || a.action === 'type' || a.action === 'scroll';
  return used && givenNumber(element) !== undefined ? a : rest;
}

/** What a call does, in words, for its row and for the question about it. The site is the one the yes would cover. */
export function browserLabel(a: BrowserCall, browser: Browser): string {
  const site = browser.siteFor(a);
  const on = site ? ` on ${site}` : '';
  const shown = browser.shownAs(a.element);
  const element = a.element === undefined ? undefined : (shown ?? `element ${a.element}`);
  switch (a.action) {
    case 'open':
      return `open ${addressToOpen(a.url ?? '?')}`;
    case 'look':
      return 'look at the page';
    case 'click':
      return `click ${element ?? '?'}${on}`;
    case 'type':
      return `type ${typedText(a.text ?? '')} into ${element ?? 'the focused field'}${on}${returns(a.text ?? '')}`;
    case 'key':
      return `press ${a.keys ?? '?'}${on}`;
    case 'scroll':
      return `scroll ${a.direction ?? 'down'}`;
    case 'back':
      return 'go back a page';
    case 'console':
      return "read the page's errors";
    case 'screenshot':
      return 'take a picture of the page';
    case 'close':
      return 'close the page';
  }
}

/** The question about a site that has no yes yet, and what the yes covers: that site, in this conversation. */
function siteQuestion(a: BrowserCall, browser: Browser): { reason: string; covers: string } | undefined {
  const site = browser.needsYes(a);
  if (site === undefined) return;
  const what = site.startsWith('localhost:') ? `${site} is a server on this Mac` : `it is the first input to ${site}`;
  return { reason: `${what}; a yes covers that site until this conversation is closed`, covers: site };
}

const failed = (e: BrowserError): ToolResult => ({ output: e.message, isError: true, summary: SUMMARIES[e.code] });

/** A result with the signed-in pages that were read for it: a refusal quotes a page as well as an answer does. */
const withSites = (browser: Browser, result: ToolResult): ToolResult => {
  const signedInSites = browser.takeSignedIn();
  return signedInSites.length ? { ...result, signedInSites } : result;
};

const SUMMARIES: Record<BrowserError['code'], string> = {
  'no-browser': 'no browser',
  busy: 'open in another quail',
  closed: 'no page open',
  gone: 'not there any more',
  refused: 'refused',
  'not-allowed': 'needs a yes',
  usage: 'invalid call',
  timeout: 'no answer',
};

/**
 * The `browser` tool: web pages in a Chrome window of quail's own (src/browser). One instance per session, on the
 * conversation's Browser, which goes along when the conversation changes modes. It is declared whether or not a
 * browser is installed, so the tool list (part of the cached prefix) never depends on that; the call then says what
 * to install.
 */
export function browserTool(browser: Browser): ToolDef {
  return defineTool({
    name: BROWSER_TOOL,
    description:
      'Use web pages in a browser window. open a url and it lists the page as numbered lines; click an element number, type into one, press keys, scroll, back. look lists the page again. console shows errors and failed requests. screenshot shows the page as an image.',
    schema: z.object({
      action: z.enum(BROWSER_ACTIONS),
      url: z.string().optional().describe('Address to open'),
      element: z.number().int().optional().describe('Element number from look'),
      text: z.string().optional().describe('Text to type; it replaces what the field holds'),
      keys: z.string().optional().describe('Keys to press, like return or cmd+a'),
      direction: z.enum(['down', 'up']).optional().describe('Where to scroll, by a page; down when left out'),
    }),
    risk: browserRisk,
    traits: traitsFor({ planMode: 'hidden', sharesPictures: true }),
    fixArgs: (a) => fixBrowserArgs(a as BrowserCall),
    alwaysAsk: (a) => siteQuestion(a as BrowserCall, browser),
    covered: (a) => {
      const to = browser.sendsTo(a as BrowserCall);
      return typeof to === 'object' && to.allowed;
    },
    refusal: async (a) => {
      const problem = await browser.problem(a as BrowserCall);
      return problem && withSites(browser, failed(problem));
    },
    sendsTo: (a) => browser.sendsTo(a as unknown as BrowserCall),
    rereads: (a) => REREADS.has(String(a.action)),
    changes: (a) => !REREADS.has(String(a.action)),
    safeToRepeat: (a) => a.action === 'scroll' || (a.action === 'key' && onlyMoves(String(a.keys))),
    label: (a) => browserLabel(a as BrowserCall, browser),
    async run(args, ctx) {
      try {
        const answer = await browser.run(args as BrowserCall, {
          signal: ctx.signal,
          approved: ctx.approvedFor,
          signedInRead: ctx.signedInRead,
          canSeeImages: ctx.canSeeImages ?? (async () => false),
        });
        return withSites(browser, answer);
      } catch (e) {
        if (e instanceof BrowserError) return withSites(browser, failed(e));
        throw e;
      }
    },
  });
}
