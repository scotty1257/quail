// A stand-in for Chrome that speaks the DevTools protocol over the pipe quail starts it with (file descriptors 3 and
// 4, messages ended by a NUL). It has no pages of its own: test/fake-chrome.ts hands it a file of them, by address, and
// it answers quail's in-page script from there, so what a real page would do is said by the test. That script itself
// is tried in the real Chrome (test/browser-live.test.ts).
import { appendFileSync, createWriteStream, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { Socket } from 'node:net';
import { join } from 'node:path';

const [folder, ...flags] = process.argv.slice(2);
const pages = () => JSON.parse(readFileSync(join(folder, 'pages.json'), 'utf8'));
const profile = flags.find((f) => f.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);

// Chrome's own lock: a link that names the process. One of a process that runs keeps a second Chrome from starting.
const lock = join(profile, 'SingletonLock');
try {
  process.kill(Number(readlinkSync(lock).split('-').at(-1)), 0);
  process.exit(21);
} catch {}
rmSync(lock, { force: true });
symlinkSync(`fake.local-${process.pid}`, lock);

const out = createWriteStream('', { fd: 4 });
// A socket, not a file stream: that one's waiting read would keep the process from ending.
const input = new Socket({ fd: 3, readable: true, writable: false });
let text = '';
input.setEncoding('utf8');
input.on('data', (chunk) => {
  const parts = (text + chunk).split('\0');
  text = parts.pop();
  for (const part of parts) receive(JSON.parse(part));
});
input.on('end', () => process.exit(0));

const send = (message) => out.write(`${JSON.stringify(message)}\0`);
const emit = (method, params, sessionId) => send({ method, params, sessionId });
let last = 0;
const next = (what) => `${what}${++last}`;

/** Frames by id: { id, parent, session, url, page, context, brace, met }. A page's top frame has its target's id. */
const frames = new Map();
/** Requests held for quail's word: what goes on once it lets one through, or stops it. */
const held = new Map();
/** Each page's addresses, for the way back. */
const history = new Map();

function show(frame, url) {
  const page = pages()[url] ?? { title: 'Empty', lines: [] };
  for (const f of [...frames.values()]) if (f.parent === frame.id) frames.delete(f.id);
  Object.assign(frame, { url, page, context: next('context'), brace: undefined, met: undefined });
  const top = topOf(frame);
  if (top === frame) history.get(frame.id).push(url);
  emit('Page.frameStartedLoading', { frameId: frame.id }, frame.session);
  emit('Runtime.executionContextsCleared', {}, frame.parent ? undefined : frame.session);
  emit('Page.frameNavigated', { frame: { id: frame.id, parentId: frame.parent, url } }, frame.session);
  const response = { url, status: page.status ?? 200, remoteIPAddress: page.ip };
  emit('Network.responseReceived', { type: 'Document', requestId: next('r'), response }, frame.session);
  const context = { uniqueId: frame.context, name: 'quail', origin: originOf(url), auxData: { frameId: frame.id } };
  emit('Runtime.executionContextCreated', { context }, frame.session);
  for (const message of page.errors ?? [])
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: message }] }, frame.session);
  for (const { id, url: inner } of page.frames ?? []) {
    const child = { id: next('frame'), parent: frame.id, session: frame.session, element: id, url: 'about:blank' };
    frames.set(child.id, child);
    emit('Page.frameAttached', { frameId: child.id, parentFrameId: frame.id }, frame.session);
    go(child, inner);
  }
  if (!page.busy) emit('Page.frameStoppedLoading', { frameId: frame.id }, frame.session);
}

const originOf = (url) => (/^https?:/.test(url) ? new URL(url).origin : '://');
const topOf = (frame) => (frame.parent ? topOf(frames.get(frame.parent)) : frame);

/** Asks quail for a page as Chrome does, following a redirect; answers what became of it. */
function go(frame, url, referrer) {
  return new Promise((resolve) => {
    const requestId = next('request');
    held.set(requestId, (errorReason) => {
      if (errorReason) return resolve({ errorText: `net::ERR_${errorReason.toUpperCase()}` });
      const page = pages()[url];
      if (page?.silent) return; // a server that never answers
      if (page?.redirect) return go(frame, page.redirect).then(resolve);
      if (page?.download) {
        emit('Browser.downloadWillBegin', { frameId: frame.id, suggestedFilename: page.download });
        return resolve({ errorText: 'net::ERR_ABORTED' });
      }
      if (frames.has(frame.id)) show(frame, url);
      resolve({});
    });
    const headers = referrer ? { Referer: referrer } : {};
    emit('Fetch.requestPaused', {
      requestId,
      frameId: frame.id,
      resourceType: 'Document',
      request: { url, method: 'GET', headers },
    });
  });
}

function openPage(url, openerId) {
  const id = next('page');
  const frame = { id, session: next('session'), url: 'about:blank', page: { lines: [] } };
  frames.set(id, frame);
  history.set(id, []);
  const targetInfo = { targetId: id, type: 'page', url: '', openerId };
  emit('Target.attachedToTarget', { sessionId: frame.session, targetInfo, waitingForDebugger: true });
  const context = { uniqueId: next('context'), name: 'quail', origin: '://', auxData: { frameId: id } };
  frame.context = context.uniqueId;
  emit('Runtime.executionContextCreated', { context }, frame.session);
  if (url !== 'about:blank') go(frame, url);
  return id;
}

/** What a page does by itself or when it is clicked, as the test says. */
function perform(frame, act = {}) {
  if (act.dialog) emit('Page.javascriptDialogOpening', { type: 'confirm', message: act.dialog }, frame.session);
  if (act.goto) go(topOf(frame), act.goto, frame.url);
  if (act.gotoFrame)
    go(
      [...frames.values()].find((f) => f.element === act.gotoFrame),
      act.to,
    );
  if (act.open) openPage(act.open, topOf(frame).id);
  if (act.lines) frame.page = { ...frame.page, lines: act.lines };
  if (act.focus !== undefined) frame.page = { ...frame.page, focus: act.focus };
}

const lineOf = (frame, id) => frame.page.lines.find((l) => l.id === id);
const factsOf = ({ text: name, role, secret, file, leads, disabled }) => ({
  name,
  role,
  secret,
  file,
  leads,
  disabled,
});

/** quail's in-page script (src/browser/inpage.ts), answered from the test's page. */
const inPage = {
  see: ({ page }) => ({ title: page.title ?? '', lines: page.lines, more: false, below: 0 }),
  facts: (frame, id) => lineOf(frame, id) && factsOf(lineOf(frame, id)),
  aim: (frame, id) => (lineOf(frame, id) ? { ...factsOf(lineOf(frame, id)), x: 5, y: 5 } : { gone: true }),
  type(frame, { id, text: typed }) {
    const line = lineOf(frame, id);
    if (!line) return { gone: true };
    if (line.secret) return { ...factsOf(line), typed: false };
    line.value = typed;
    return { ...factsOf(line), typed: true };
  },
  focused(frame) {
    const { page } = frame;
    const { focus } = page;
    if (page.steals !== undefined) frame.page = { ...page, focus: page.steals };
    if (focus === undefined) return {};
    const line = page.lines.find((l) => l.id === focus);
    return line.kind === 'frame' ? { frame: focus } : { ...factsOf(line), id: focus };
  },
  scroll: ({ page }) => ({ moved: !!page.scrolls }),
  frameBox: () => ({ x: 0, y: 100, width: 800, height: 600 }),
  over: () => true,
  brace(frame, brace) {
    Object.assign(frame, { brace, met: { landed: false } });
  },
  unbrace(frame) {
    frame.brace = undefined;
    return frame.met;
  },
};

/** Hands an input event to the frame that gets it, whose brace (see inpage.ts) decides whether it arrives. */
function land(frame, act) {
  const arrives = frame.brace && frame.brace.let !== 'none';
  frame.met = arrives ? { landed: true } : { landed: false, stopped: 'site' };
  if (!arrives) return;
  appendFileSync(join(folder, 'landed'), `${JSON.stringify({ url: frame.url, act })}\n`);
  if (act.click !== undefined) perform(frame, frame.page.on?.[act.click]);
  if (act.key === 'Enter') perform(frame, frame.page.on?.enter);
}

function focusedFrame(frame) {
  const line = frame.page.lines.find((l) => l.id === frame.page.focus);
  if (line?.kind !== 'frame') return frame;
  return focusedFrame([...frames.values()].find((f) => f.parent === frame.id && f.element === line.id));
}

const commands = {
  'Target.createTarget': () => ({ targetId: openPage('about:blank') }),
  'Target.closeTarget': ({ targetId }) => closePage(targetId),
  'Browser.close': () => void setTimeout(() => process.exit(0), 10),
  'Page.navigate': ({ url }, frame) => (url === 'about:blank' ? show(frame, url) : go(frame, url)),
  'Page.getNavigationHistory': (_, frame) => {
    const urls = history.get(frame.id);
    return { currentIndex: urls.length - 1, entries: urls.map((url, id) => ({ id, url })) };
  },
  'Page.navigateToHistoryEntry': ({ entryId }, frame) => {
    go(frame, history.get(frame.id)[entryId]);
  },
  'Page.getLayoutMetrics': () => ({
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
    visualViewport: { clientWidth: 1600 },
  }),
  'Page.captureScreenshot': () => ({ data: Buffer.from('a picture').toString('base64') }),
  'Fetch.continueRequest': ({ requestId }) => release(requestId),
  'Fetch.failRequest': ({ requestId, errorReason }) => release(requestId, errorReason),
  'Input.dispatchMouseEvent': ({ type }, top) => {
    if (type !== 'mousePressed') return;
    const all = [...frames.values()].filter((f) => topOf(f) === top && f.page);
    const aimed = all.find((f) => f.brace?.let === 'click');
    const slid = all.find((f) => f.page.slides);
    if (slid ?? aimed) land(slid ?? aimed, { click: aimed?.brace.id });
  },
  'Input.dispatchKeyEvent': ({ type, key }, top) => {
    if (type !== 'keyUp') land(focusedFrame(top), { key });
  },
  'Runtime.evaluate': ({ expression, uniqueContextId, returnByValue }) => {
    const frame = [...frames.values()].find((f) => f.context === uniqueContextId);
    if (!frame) throw new Error('uniqueContextId not found');
    const [name, arg] = JSON.parse(`[${expression.slice('quail('.length, -1).replace(/undefined$/, 'null')}]`);
    if (!returnByValue) return { result: { objectId: `${frame.id} ${arg}` } };
    return { result: { value: inPage[name](frame, arg) } };
  },
  'DOM.describeNode': ({ objectId }) => {
    const [parent, element] = objectId.split(' ');
    const frame = [...frames.values()].find((f) => f.parent === parent && f.element === Number(element));
    return { node: { frameId: frame?.id } };
  },
};

function release(requestId, errorReason) {
  const go = held.get(requestId);
  held.delete(requestId);
  go?.(errorReason);
}

function closePage(id) {
  const frame = frames.get(id);
  if (!frame) return;
  frames.delete(id);
  emit('Target.detachedFromTarget', { sessionId: frame.session });
}

async function receive({ id, method, params, sessionId }) {
  appendFileSync(join(folder, 'sent'), `${JSON.stringify({ method, params })}\n`);
  const frame = [...frames.values()].find((f) => f.session === sessionId && !f.parent);
  try {
    send({ id, sessionId, result: (await commands[method]?.(params, frame)) ?? {} });
  } catch (e) {
    send({ id, sessionId, error: { message: e.message } });
  }
}

/** The test's own hand on the pages: what they do between two of quail's calls. */
const hand = createServer(async (q, r) => {
  let body = '';
  for await (const chunk of q) body += chunk;
  const { crash, close, request, ...act } = JSON.parse(body);
  const top = [...frames.values()].findLast((f) => !f.parent);
  if (crash) process.kill(process.pid, 'SIGKILL');
  if (close) closePage(top.id);
  let answer = {};
  if (request) {
    const requestId = next('request');
    const decided = new Promise((resolve) => held.set(requestId, (stopped) => resolve({ stopped: stopped ?? false })));
    const { url, headers = {}, unknown } = request;
    const frameId = unknown ? 'nobody' : top.id;
    emit('Fetch.requestPaused', {
      requestId,
      frameId,
      resourceType: 'Fetch',
      request: { url, method: 'GET', headers },
    });
    answer = await decided;
  }
  if (top) perform(top, act);
  setTimeout(() => r.end(JSON.stringify(answer)), 30);
});
rmSync(join(folder, 'hand'), { force: true }); // of one that crashed
hand.listen(join(folder, 'hand'));
