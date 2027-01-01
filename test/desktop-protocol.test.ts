import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { EffectShown } from '../src/autonomy/effect';
import type { Outcome } from '../src/autonomy/outcomes';
import {
  agentEventSchema,
  CAPABILITIES,
  decodeFrame,
  type Frame,
  HELPER_CAPABILITIES,
  LineSplitter,
  MAX_FRAME_BYTES,
  methodSchemas,
  PICTURE_LIMITS,
  PROTOCOL,
  VOICE_LIMITS,
} from '../src/engine/protocol';
import { QUESTION_LIMITS, readQuestion } from '../src/interaction/question';
import type { SourceName } from '../src/keeper/types';
import type { PermissionName } from '../src/sense/envelope';

const ROOT = join(__dirname, 'fixtures', 'desktop', 'v1');
const FRAMES = join(ROOT, 'frames');
const STREAMS = join(ROOT, 'streams');
const encoder = new TextEncoder();

function fixtureFiles(dir: string): Array<{ name: string; text: string }> {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json') || name.endsWith('.jsonl'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
}

/** A text event whose JSON line is exactly `bytes` bytes long, newline excluded. */
function paddedEventLine(bytes: number): string {
  const base = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 1, event: { type: 'text', text: '' } });
  const pad = bytes - Buffer.byteLength(base, 'utf8');
  return JSON.stringify({ kind: 'event', sessionId: 's1', seq: 1, event: { type: 'text', text: 'a'.repeat(pad) } });
}

describe('valid and invalid frame fixtures', () => {
  const valid = fixtureFiles(join(FRAMES, 'valid'));
  const invalid = fixtureFiles(join(FRAMES, 'invalid'));

  it('has every valid frame fixture', () => {
    expect(valid.map((f) => f.name)).toEqual([
      'assistant-told.json',
      'assistant.json',
      'event-approval-requested-args.json',
      'event-approval-requested-command.json',
      'event-approval-requested-rerun.json',
      'event-approval-requested-shown.json',
      'event-approval-requested.json',
      'event-client-effect-save-html.json',
      'event-client-effect.json',
      'event-command-output-drawing.json',
      'event-command-output.json',
      'event-mockup-picture-requested.json',
      'event-mockups-changed-empty.json',
      'event-mockups-changed.json',
      'event-notice-error.json',
      'event-notice-info.json',
      'event-notice-ok.json',
      'event-prompt-closed.json',
      'event-prompt-requested.json',
      'event-queue-updated-next.json',
      'event-reading.json',
      'event-spent-search-decision.json',
      'event-spent.json',
      'event-status-changed-busy.json',
      'event-status-changed-context.json',
      'event-status-changed-no-stop.json',
      'event-status-changed-title.json',
      'event-tool-draft.json',
      'event-tool-end-card-calc.json',
      'event-tool-end-card-clock.json',
      'event-tool-end-card-graph.json',
      'event-tool-end-card-json.json',
      'event-tool-end-card-list.json',
      'event-tool-end-card-matches.json',
      'event-tool-end-card-page.json',
      'event-tool-end-card-problems.json',
      'event-tool-end-card-table.json',
      'event-tool-end-effect.json',
      'event-tool-end-finance.json',
      'event-tool-end-map-climb.json',
      'event-tool-end-map-route.json',
      'event-tool-end-map.json',
      'event-tool-end-sources.json',
      'event-tool-end-weather.json',
      'event-tool-start.json',
      'event-transcript-reset.json',
      'event-turn-ended-goes-on.json',
      'event-turn-ended-numbered.json',
      'event-turn-ended.json',
      'event-turn-started-at.json',
      'event-turn-started-images.json',
      'event-turn-started-untyped.json',
      'event-viewer-scene-none.json',
      'event-viewer-scene.json',
      'event-viewer-snapshot-requested.json',
      'hello.json',
      'live-unseen.json',
      'live.json',
      'log.json',
      'pictures.json',
      'ready-hub.json',
      'ready.json',
      'reject.json',
      'reply-error-needs-passkey.json',
      'reply-error-stale.json',
      'reply-ok.json',
      'request-assistant-again.json',
      'request-assistant-allow.json',
      'request-assistant-answer-edit.json',
      'request-assistant-answer.json',
      'request-assistant-digest.json',
      'request-assistant-end.json',
      'request-assistant-get.json',
      'request-assistant-go-on.json',
      'request-assistant-mail-setup.json',
      'request-assistant-not-now.json',
      'request-assistant-nudge-draft.json',
      'request-assistant-nudge-react.json',
      'request-assistant-pause.json',
      'request-assistant-permission.json',
      'request-assistant-phone.json',
      'request-assistant-receipts.json',
      'request-assistant-refresh.json',
      'request-assistant-renew.json',
      'request-assistant-reply.json',
      'request-assistant-resume.json',
      'request-assistant-send-now.json',
      'request-assistant-set-up.json',
      'request-assistant-settle.json',
      'request-assistant-take-back.json',
      'request-assistant-tone-end.json',
      'request-assistant-tone-set-unread.json',
      'request-assistant-tone-set.json',
      'request-assistant-want-add-ok.json',
      'request-assistant-want-add.json',
      'request-assistant-want-end.json',
      'request-assistant-wrong.json',
      'request-command-invoke-image.json',
      'request-config-set.json',
      'request-copy-done.json',
      'request-decision-answer.json',
      'request-extensions-enable.json',
      'request-extensions-get-server.json',
      'request-extensions-get-skill.json',
      'request-extensions-list.json',
      'request-extensions-mcp-remove.json',
      'request-extensions-mcp-save.json',
      'request-extensions-restart.json',
      'request-extensions-skill-delete.json',
      'request-extensions-skill-save.json',
      'request-files-complete.json',
      'request-image-read-sent.json',
      'request-memory-edit.json',
      'request-mockup-html.json',
      'request-mockup-keep.json',
      'request-mockup-open.json',
      'request-mockup-pick.json',
      'request-mockup-picture-error.json',
      'request-mockup-picture.json',
      'request-mockup-point.json',
      'request-models-unload.json',
      'request-money-account-remove.json',
      'request-money-account-save-balance.json',
      'request-money-account-save.json',
      'request-money-balance.json',
      'request-money-budget.json',
      'request-money-edit.json',
      'request-money-holding-remove.json',
      'request-money-holding-save-fund.json',
      'request-money-holding-save.json',
      'request-money-import-two-columns.json',
      'request-money-import.json',
      'request-money-imports.json',
      'request-money-layout.json',
      'request-money-overview.json',
      'request-money-pair.json',
      'request-money-preview.json',
      'request-money-rule-remove.json',
      'request-money-rules.json',
      'request-money-suggest.json',
      'request-money-transactions.json',
      'request-money-undo.json',
      'request-money-unpair.json',
      'request-money-upload.json',
      'request-pictures-again.json',
      'request-pictures-draw-image.json',
      'request-pictures-draw-library.json',
      'request-pictures-draw.json',
      'request-pictures-list.json',
      'request-pictures-read.json',
      'request-pictures-remove.json',
      'request-pictures-stop.json',
      'request-projects-clone.json',
      'request-projects-egg-automatic.json',
      'request-projects-egg.json',
      'request-projects-glance.json',
      'request-projects-pin.json',
      'request-prompt-answer.json',
      'request-schedules-add.json',
      'request-schedules-list.json',
      'request-schedules-remove.json',
      'request-schedules-run.json',
      'request-session-attach-generation.json',
      'request-session-attach.json',
      'request-session-live.json',
      'request-session-open-today.json',
      'request-session-open.json',
      'request-session-revise-retry.json',
      'request-session-revise.json',
      'request-session-share.json',
      'request-sessions-inspect.json',
      'request-sessions-list-folder.json',
      'request-sessions-list.json',
      'request-sessions-pin.json',
      'request-sessions-seen-turn.json',
      'request-sessions-seen.json',
      'request-todos-set.json',
      'request-tune-get.json',
      'request-tune-reload.json',
      'request-tune-reset.json',
      'request-tune-set.json',
      'request-turn-interrupt.json',
      'request-turn-submit-queued.json',
      'request-turn-submit.json',
      'request-viewer-camera.json',
      'request-viewer-clip.json',
      'request-viewer-flag.json',
      'request-viewer-mesh.json',
      'request-viewer-select.json',
      'request-viewer-snapshot-error.json',
      'request-viewer-snapshot.json',
      'saved.json',
    ]);
  });

  it.each(valid)('decodes $name', ({ text }) => {
    const result = decodeFrame(text.trimEnd());
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it.each(invalid)('rejects $name with the code in its file name', ({ name, text }) => {
    const expected = name.split('--')[0];
    const result = decodeFrame(text.trimEnd());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(expected);
  });
});

describe('stream fixtures ride the protocol', () => {
  const streams = fixtureFiles(STREAMS);

  it('has the replay fixtures', () => {
    expect(streams.length).toBeGreaterThan(0);
  });

  it.each(streams)('every line of $name decodes as an event frame', ({ text }) => {
    for (const line of text.split('\n').filter((l) => l.trim() !== '')) {
      const wrapped = JSON.stringify({ kind: 'event', sessionId: 's1', ...JSON.parse(line) });
      const result = decodeFrame(wrapped);
      expect(result.ok, wrapped).toBe(true);
    }
  });
});

describe('how full the context was before a compaction', () => {
  const compacted = (before: unknown) =>
    JSON.stringify({ kind: 'event', sessionId: 's1', seq: 3, event: { type: 'compacted', before } });

  it('is a share of the usable context, as the engine sends it: a fraction, and above one when it overflowed', () => {
    for (const before of [0, 0.5, 0.867, 1, 1.04]) expect(decodeFrame(compacted(before)).ok, String(before)).toBe(true);
  });

  it('is refused when it is not a number from zero up', () => {
    for (const before of [-0.1, '0.867', null, undefined]) {
      expect(decodeFrame(compacted(before)).ok, String(before)).toBe(false);
    }
  });
});

describe('request params are checked against their method', () => {
  it('rejects a valid method name with another method’s params', () => {
    const line = JSON.stringify({
      kind: 'request',
      requestId: 'r1',
      method: 'session.close',
      params: { sessionId: 's1', text: 'hi' },
    });
    expect(decodeFrame(line).ok).toBe(false);
  });

  it('decodes session.setAuto with a boolean and rejects anything else', () => {
    const line = (params: unknown) =>
      JSON.stringify({ kind: 'request', requestId: 'r1', method: 'session.setAuto', params });
    expect(decodeFrame(line({ sessionId: 's1', auto: false })).ok).toBe(true);
    expect(decodeFrame(line({ sessionId: 's1', auto: 'false' })).ok).toBe(false);
    expect(decodeFrame(line({ sessionId: 's1', auto: true, planMode: true })).ok).toBe(false);
  });

  it('decodes session.diff for this session or the last turn, and nothing else', () => {
    const line = (params: unknown) =>
      JSON.stringify({ kind: 'request', requestId: 'r1', method: 'session.diff', params });
    expect(decodeFrame(line({ sessionId: 's1', scope: 'session' })).ok).toBe(true);
    expect(decodeFrame(line({ sessionId: 's1', scope: 'turn' })).ok).toBe(true);
    expect(decodeFrame(line({ sessionId: 's1', scope: 'git' })).ok).toBe(false);
    expect(decodeFrame(line({ sessionId: 's1' })).ok).toBe(false);
    expect(decodeFrame(line({ sessionId: 's1', scope: 'session', path: '/etc' })).ok).toBe(false);
  });

  it('decodes session.context for one conversation, and refuses a field it does not name', () => {
    const line = (params: unknown) =>
      JSON.stringify({ kind: 'request', requestId: 'r1', method: 'session.context', params });
    expect(decodeFrame(line({ sessionId: 's1' })).ok).toBe(true);
    expect(decodeFrame(line({})).ok).toBe(false);
    expect(decodeFrame(line({ sessionId: '' })).ok).toBe(false);
    expect(decodeFrame(line({ sessionId: 's1', messages: true })).ok).toBe(false);
  });

  it('has a params schema for each method, the hub and data methods included', () => {
    expect(Object.keys(methodSchemas)).toHaveLength(139);
    expect(Object.keys(methodSchemas)).toEqual(
      expect.arrayContaining([
        'session.attach',
        'request.outcome',
        'session.share',
        'session.diff',
        'session.context',
        'session.revise',
        'sessions.inspect',
        'sessions.pin',
        'sessions.seen',
        'todos.set',
        'thinking.get',
        'thinking.set',
        'tune.get',
        'tune.set',
        'tune.reload',
        'models.unload',
        'projects.glance',
        'projects.pin',
        'projects.egg',
        'schedules.list',
        'schedules.add',
        'schedules.run',
        'schedules.remove',
        'money.overview',
        'money.transactions',
        'money.edit',
        'money.unpair',
        'money.pair',
        'money.account.save',
        'money.account.remove',
        'money.balance',
        'money.budget',
        'money.holding.save',
        'money.holding.remove',
        'money.rules',
        'money.rule.remove',
        'money.upload',
        'money.preview',
        'money.import',
        'money.imports',
        'money.undo',
        'money.suggest',
        'money.layout',
        'config.set',
        'files.complete',
        'image.read',
        'viewer.mesh',
        'viewer.snapshot',
        'voice.transcribe.start',
        'voice.synthesize',
        'mockup.html',
        'mockup.picture',
        'mockup.open',
        'mockup.pick',
        'mockup.point',
        'mockup.keep',
        'extensions.list',
        'extensions.get',
        'extensions.skill.save',
        'extensions.skill.delete',
        'extensions.mcp.save',
        'extensions.mcp.remove',
        'extensions.enable',
        'extensions.restart',
        'assistant.get',
        'assistant.receipts',
        'assistant.answer',
        'assistant.reply',
        'assistant.takeBack',
        'assistant.sendNow',
        'assistant.settle',
        'assistant.again',
        'assistant.wrong',
        'assistant.pause',
        'assistant.resume',
        'assistant.notNow',
        'assistant.allow',
        'assistant.renew',
        'assistant.end',
        'assistant.goOn',
        'assistant.refresh',
        'assistant.permission',
        'assistant.setUp',
        'assistant.mailSetup',
        'assistant.phone',
        'assistant.nudge.react',
        'assistant.nudge.draft',
        'assistant.want.add',
        'assistant.want.end',
        'assistant.tone.set',
        'assistant.tone.end',
        'assistant.digest',
        'pictures.list',
        'pictures.draw',
        'pictures.again',
        'pictures.stop',
        'pictures.remove',
        'pictures.read',
      ]),
    );
  });

  it('bounds what the Extensions page may send, and refuses a reserved name in an env or headers table', () => {
    const line = (method: string, params: unknown) =>
      JSON.stringify({ kind: 'request', requestId: 'r1', method, params });
    const save = { name: 'gh', create: true, command: 'npx' };
    expect(decodeFrame(line('extensions.mcp.save', { ...save, env: { TOKEN: '$TOKEN' } })).ok).toBe(true);
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, 'v']));
    expect(decodeFrame(line('extensions.mcp.save', { ...save, env: many })).ok).toBe(false);
    expect(decodeFrame(line('extensions.mcp.save', { ...save, env: { A: 1 } })).ok).toBe(false);
    // Written as text so JSON.parse makes an own __proto__ key, as a hostile client's frame would.
    const proto = `{"kind":"request","requestId":"r1","method":"extensions.mcp.save","params":{"name":"gh","create":true,"command":"npx","headers":{"__proto__":"x"}}}`;
    expect(decodeFrame(proto).ok).toBe(false);
    expect(decodeFrame(line('extensions.mcp.save', { ...save, args: Array(101).fill('a') })).ok).toBe(false);
    // A skill's get names an origin; a server's names only the server.
    expect(decodeFrame(line('extensions.get', { kind: 'server', name: 'gh', origin: 'user' })).ok).toBe(false);
    expect(decodeFrame(line('extensions.get', { kind: 'skill', name: 'tdd' })).ok).toBe(false);
    expect(
      decodeFrame(
        line('extensions.skill.save', { name: 'a', description: 'd', body: 'b'.repeat(262_145), create: true }),
      ).ok,
    ).toBe(false);
  });

  it('takes from one to a hundred folders for the project cards, each by a whole path of a sane length (1.32)', () => {
    const glance = (paths: unknown) =>
      decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r1', method: 'projects.glance', params: { paths } }))
        .ok;
    const many = (n: number) => Array.from({ length: n }, (_, i) => `/srv/${i}`);
    expect(glance(many(1))).toBe(true);
    expect(glance(many(100))).toBe(true);
    expect(glance(many(101))).toBe(false);
    expect(glance([`/${'x'.repeat(4096)}`])).toBe(false);
    expect(glance([''])).toBe(false);
    expect(glance('/srv/1')).toBe(false);
  });

  it('takes the whole path of one folder for the list of its conversations (1.32)', () => {
    const list = (folder: unknown) =>
      decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r1', method: 'sessions.list', params: { folder } })).ok;
    expect(list('/srv/site')).toBe(true);
    for (const folder of ['site', './site', '~/site', '', `/${'x'.repeat(4096)}`, ['/srv/site'], null])
      expect(list(folder), JSON.stringify(folder)).toBe(false);
  });

  it('takes a search of the titles alone, and nothing but yes or no for it (1.30)', () => {
    const list = (params: object) =>
      decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r1', method: 'sessions.list', params })).ok;
    expect(list({ query: 'parser', titles: true, limit: 6 })).toBe(true);
    expect(list({ query: 'parser', titles: false })).toBe(true);
    expect(list({ query: 'parser', titles: 'yes' })).toBe(false);
  });

  it('takes the text a fact had when its form was opened, however long, and an edit without it (1.25)', () => {
    const edit = (more: object) =>
      decodeFrame(
        JSON.stringify({
          kind: 'request',
          requestId: 'r1',
          method: 'memory.edit',
          params: { uid: 'm1', text: 'Lives in Lisbon.', ...more },
        }),
      ).ok;
    expect(edit({})).toBe(true);
    // A fact the memory tool or a sync stored can be longer than one the owner may type.
    expect(edit({ was: 'x'.repeat(5000) })).toBe(true);
    for (const was of [null, 3, ['Lives in Porto.']]) expect(edit({ was }), String(was)).toBe(false);
  });

  it.each([
    ['sessions.rename', { sessionId: 's1' }, 'title', "A conversation's name can be at most 120 characters."],
    ['memory.add', {}, 'text', 'A fact can be at most 2,000 characters.'],
    ['memory.edit', { uid: 'm1' }, 'text', 'A fact can be at most 2,000 characters.'],
    ['projects.clone', { url: 'https://example.test/r.git' }, 'name', 'A folder name can be at most 64 characters.'],
    ['projects.clone', {}, 'url', 'A repository address can be at most 2,000 characters.'],
    [
      'extensions.skill.save',
      { name: 'a', body: 'b', create: true },
      'description',
      'A description can be at most 1,000 characters.',
    ],
    ['extensions.mcp.save', { name: 'a', create: true }, 'command', 'A command can be at most 4,096 characters.'],
  ])('%s refuses %s with too long a %s in words the page can show', (method, params, field, limit) => {
    const max = Number(/([\d,]+) characters/.exec(limit)?.[1].replace(',', ''));
    const line = (length: number) =>
      JSON.stringify({
        kind: 'request',
        requestId: 'r1',
        method,
        params: { ...params, [field]: 'x'.repeat(length) },
      });
    expect(decodeFrame(line(max)).ok).toBe(true);
    for (const length of [max + 1, max * 3])
      expect(decodeFrame(line(length))).toMatchObject({
        ok: false,
        code: 'invalid',
        message: `${limit} Shorten it and try again.`,
      });
  });

  it("counts a conversation's name as its reader does, so 120 emoji of several parts are not too long", () => {
    const rename = (title: string) =>
      decodeFrame(
        JSON.stringify({
          kind: 'request',
          requestId: 'r1',
          method: 'sessions.rename',
          params: { sessionId: 's', title },
        }),
      ).ok;
    expect(rename('👨\u200D👩\u200D👧'.repeat(120))).toBe(true);
    expect(rename('👨\u200D👩\u200D👧'.repeat(121))).toBe(false);
    // The spaces around it are not kept, so they do not count.
    expect(rename(`  ${'x'.repeat(120)}  `)).toBe(true);
  });

  it('still names the param in a refusal only a program can cause', () => {
    const line = JSON.stringify({
      kind: 'request',
      requestId: 'r1',
      method: 'sessions.rename',
      params: { title: 'x' },
    });
    expect(decodeFrame(line)).toMatchObject({ ok: false, message: expect.stringMatching(/^params\.sessionId: /) });
  });

  it('caps what a viewer may send: 200 selected pieces, 400 visible, 200 hidden flags, 300 characters of error', () => {
    const line = (method: string, params: Record<string, unknown>) =>
      JSON.stringify({ kind: 'request', requestId: 'r1', method, params: { sessionId: 's1', ...params } });
    const answer = { snapshotId: 'x', visible: [], hiddenFlags: [] };
    expect(decodeFrame(line('viewer.select', { selection: Array(200).fill('f1') })).ok).toBe(true);
    expect(decodeFrame(line('viewer.select', { selection: Array(201).fill('f1') })).ok).toBe(false);
    const visible = (n: number) => Array(n).fill({ name: 'f1', share: 0.001 });
    expect(decodeFrame(line('viewer.snapshot', { ...answer, visible: visible(400) })).ok).toBe(true);
    expect(decodeFrame(line('viewer.snapshot', { ...answer, visible: visible(401) })).ok).toBe(false);
    expect(decodeFrame(line('viewer.snapshot', { ...answer, hiddenFlags: Array(201).fill(1) })).ok).toBe(false);
    expect(decodeFrame(line('viewer.snapshot', { ...answer, error: 'e'.repeat(300) })).ok).toBe(true);
    expect(decodeFrame(line('viewer.snapshot', { ...answer, error: 'e'.repeat(301) })).ok).toBe(false);
    expect(decodeFrame(line('viewer.flag', { id: 1, remove: true })).ok).toBe(true);
    expect(decodeFrame(line('viewer.flag', { id: 1.5, remove: true })).ok).toBe(false);
  });

  it('caps what a mockups pane may send: a set name, a letter A to C, a point and a keep path', () => {
    const line = (method: string, params: Record<string, unknown>) =>
      JSON.stringify({ kind: 'request', requestId: 'r1', method, params: { sessionId: 's1', ...params } });
    const at = { set: 'login form', letter: 'A' };
    const point = { ...at, tag: 'button', text: 't'.repeat(60), path: 'p'.repeat(120) };
    expect(decodeFrame(line('mockup.point', point)).ok).toBe(true);
    expect(decodeFrame(line('mockup.point', { ...point, path: 'p'.repeat(121) })).ok).toBe(false);
    expect(decodeFrame(line('mockup.point', { ...point, tag: 't'.repeat(17) })).ok).toBe(false);
    expect(decodeFrame(line('mockup.open', { ...at, set: 's'.repeat(60) })).ok).toBe(true);
    expect(decodeFrame(line('mockup.open', { ...at, set: 's'.repeat(61) })).ok).toBe(false);
    expect(decodeFrame(line('mockup.open', { ...at, set: '' })).ok).toBe(false);
    expect(decodeFrame(line('mockup.html', { ...at, letter: 'b' })).ok).toBe(false);
    expect(decodeFrame(line('mockup.keep', { ...at, path: '' })).ok).toBe(false);
    expect(decodeFrame(line('mockup.keep', { ...at, path: 'x'.repeat(501) })).ok).toBe(false);
    const answer = { pictureId: 'p1', outline: '' };
    expect(decodeFrame(line('mockup.picture', { ...answer, outline: 'o'.repeat(4000) })).ok).toBe(true);
    expect(decodeFrame(line('mockup.picture', { ...answer, outline: 'o'.repeat(4001) })).ok).toBe(false);
    expect(decodeFrame(line('mockup.picture', { ...answer, pictureId: 'p'.repeat(65) })).ok).toBe(false);
    expect(decodeFrame(line('mockup.picture', { ...answer, error: 'e'.repeat(301) })).ok).toBe(false);
  });
});

describe('version', () => {
  it('is 1.41, and offers what only the hub serves from the hub, not from the one-conversation helper', () => {
    expect(PROTOCOL).toEqual({ major: 1, minor: 41 });
    expect(CAPABILITIES).toContain('viewer3d');
    expect(CAPABILITIES).toContain('voice');
    expect(CAPABILITIES).toContain('mockups');
    expect(CAPABILITIES).toContain('assistant');
    expect(CAPABILITIES).toContain('pictures');
    expect(HELPER_CAPABILITIES).toEqual(['session', 'turn', 'decision', 'commands']);
  });
});

describe('taking a queued message back', () => {
  const ok = (params: unknown) =>
    decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r1', method: 'queue.recall', params })).ok;

  it('takes the newest, or one named by its place in the queue and its words', () => {
    expect(ok({ sessionId: 's1' })).toBe(true);
    expect(ok({ sessionId: 's1', index: 2, text: 'then commit it' })).toBe(true);
    expect(ok({ sessionId: 's1', index: 0, text: '' })).toBe(true);
    expect(ok({ sessionId: 's1', index: -1, text: 'x' })).toBe(false);
    expect(ok({ sessionId: 's1', index: 1.5, text: 'x' })).toBe(false);
    expect(ok({ sessionId: 's1', index: 0, text: 7 })).toBe(false);
    expect(ok({ sessionId: 's1', index: 0, text: 'x', images: [] })).toBe(false);
  });

  it('refuses half a name: a place alone could take whichever message sits there now, words alone the newest', () => {
    expect(ok({ sessionId: 's1', index: 1 })).toBe(false);
    expect(ok({ sessionId: 's1', text: 'then commit it' })).toBe(false);
  });
});

describe('the voice methods (1.5)', () => {
  const line = (method: string, params: unknown) =>
    JSON.stringify({ kind: 'request', requestId: 'r1', method, params });
  const ok = (method: string, params: unknown) => decodeFrame(line(method, params)).ok;

  it('opens, feeds, finishes and cancels a clip named by its id', () => {
    expect(ok('voice.transcribe.start', {})).toBe(true);
    expect(ok('voice.transcribe.start', { seconds: 5 })).toBe(false);
    expect(ok('voice.transcribe.append', { clipId: 'c1', data: 'UklGRg==' })).toBe(true);
    expect(ok('voice.transcribe.finish', { clipId: 'c1' })).toBe(true);
    expect(ok('voice.transcribe.cancel', { clipId: 'c1' })).toBe(true);
    expect(ok('voice.transcribe.finish', { clipId: '' })).toBe(false);
  });

  it('takes base64 pieces of at most 512 KiB characters, and nothing that is not base64', () => {
    const piece = (n: number) => 'A'.repeat(n);
    expect(ok('voice.transcribe.append', { clipId: 'c1', data: piece(VOICE_LIMITS.chunkChars) })).toBe(true);
    expect(ok('voice.transcribe.append', { clipId: 'c1', data: piece(VOICE_LIMITS.chunkChars + 4) })).toBe(false);
    expect(ok('voice.transcribe.append', { clipId: 'c1', data: 'not base64!' })).toBe(false);
    expect(ok('voice.transcribe.append', { clipId: 'c1', data: '' })).toBe(false);
    // The largest append still fits a frame, with room for its envelope.
    const big = line('voice.transcribe.append', { clipId: 'c'.repeat(64), data: piece(VOICE_LIMITS.chunkChars) });
    expect(Buffer.byteLength(big)).toBeLessThan(MAX_FRAME_BYTES);
  });

  it('speaks at most 200 characters at a time, and never nothing', () => {
    expect(ok('voice.synthesize', { text: 'a'.repeat(200) })).toBe(true);
    expect(ok('voice.synthesize', { text: 'a'.repeat(201) })).toBe(false);
    expect(ok('voice.synthesize', { text: '  ' })).toBe(false);
    expect(ok('voice.synthesize', { text: 'Hi.', voice: 'refined' })).toBe(false);
  });

  it('lets a message say it was spoken, as a boolean', () => {
    expect(ok('turn.submit', { sessionId: 's1', text: 'hi', spoken: true })).toBe(true);
    expect(ok('turn.submit', { sessionId: 's1', text: 'hi', spoken: 'yes' })).toBe(false);
  });
});

describe('when a frame was sent (1.3)', () => {
  const line = (at: unknown) =>
    JSON.stringify({ kind: 'event', sessionId: 's1', seq: 1, at, event: { type: 'text', text: 'hi' } });

  it('lets an event frame say when it was sent, in whole milliseconds since 1970', () => {
    const result = decodeFrame(line(1_797_170_700_000));
    expect(result.ok).toBe(true);
    if (result.ok && result.frame.kind === 'event') expect(result.frame.at).toBe(1_797_170_700_000);
  });

  it('refuses a time that is not a whole, non-negative number', () => {
    for (const at of [-1, 1.5, '2026-12-13T14:05:00Z', null]) expect(decodeFrame(line(at)).ok, String(at)).toBe(false);
  });
});

describe('how full the context is (1.3)', () => {
  const status = { kind: 'status.changed', mode: 'chat', auto: false, planMode: false, model: 'm', think: false };
  const line = (extra: object) =>
    JSON.stringify({ kind: 'event', sessionId: 's1', seq: 1, controller: { ...status, ...extra } });

  it("lets status.changed say the tokens in use, the model's window and where compaction starts", () => {
    const result = decodeFrame(line({ contextUsed: 12_400, contextLimit: 131_072, contextCompactAt: 95_846 }));
    expect(result.ok).toBe(true);
    if (result.ok && result.frame.kind === 'event') {
      expect(result.frame.controller).toMatchObject({
        contextUsed: 12_400,
        contextLimit: 131_072,
        contextCompactAt: 95_846,
      });
    }
  });

  it('takes a status with none of them, and one with the count alone when the window is not known', () => {
    expect(decodeFrame(line({})).ok).toBe(true);
    expect(decodeFrame(line({ contextUsed: 0 })).ok).toBe(true);
  });

  it('refuses a window or a compaction point that is not a whole number above zero, and a count below zero', () => {
    for (const bad of [0, -1, 1.5, '131072', null]) {
      expect(decodeFrame(line({ contextLimit: bad })).ok, `limit ${bad}`).toBe(false);
      expect(decodeFrame(line({ contextCompactAt: bad })).ok, `compactAt ${bad}`).toBe(false);
    }
    for (const bad of [-1, 1.5, '12400', null]) expect(decodeFrame(line({ contextUsed: bad })).ok).toBe(false);
  });
});

describe("a notice's tone (1.5, 1.10, 1.25)", () => {
  it('may be information, news, good news or an error; without one the notice is a warning', () => {
    for (const tone of ['info', 'accent', 'ok', 'error', undefined])
      expect(agentEventSchema.safeParse({ type: 'notice', text: 'Said.', ...(tone ? { tone } : {}) }).success).toBe(
        true,
      );
    for (const tone of ['warn', 'loud', ''])
      expect(agentEventSchema.safeParse({ type: 'notice', text: 'Said.', tone }).success).toBe(false);
  });
});

describe("a notice's topic and chip (1.14)", () => {
  it('carries a topic it knows and a short chip, and refuses others', () => {
    const notice = {
      type: 'notice',
      text: 'Switching thinking…',
      tone: 'info',
      topic: 'thinking',
      chip: 'Thinking changed',
    };
    expect(agentEventSchema.safeParse(notice).success).toBe(true);
    expect(agentEventSchema.safeParse({ ...notice, topic: 'weather' }).success).toBe(false);
    expect(agentEventSchema.safeParse({ ...notice, chip: '' }).success).toBe(false);
    expect(agentEventSchema.safeParse({ ...notice, chip: 'x'.repeat(61) }).success).toBe(false);
  });
});

describe('a question and its pick (1.13)', () => {
  const QUESTION = { text: 'Which backend should the app use?', options: ['SQLite', 'Postgres', 'Flat JSON files'] };
  const asked = {
    kind: 'approval.requested',
    decisionId: 'd1',
    tool: 'ask_user',
    label: QUESTION.text,
    risk: 'safe',
    question: QUESTION,
    choices: ['pick', 'feedback', 'no'],
  };
  const event = (controller: object) =>
    JSON.stringify({ kind: 'event', sessionId: 's1', seq: 1, turnId: 't1', controller });
  const withQuestion = (question: unknown) => event({ ...asked, question });
  const answer = (value: unknown) =>
    JSON.stringify({
      kind: 'request',
      requestId: 'r1',
      method: 'decision.answer',
      params: { sessionId: 's1', decisionId: 'd1', answer: value },
    });

  it('lets approval.requested carry a question with its options, and offer a pick', () => {
    const result = decodeFrame(event(asked));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok && result.frame.kind === 'event') {
      expect(result.frame.controller).toMatchObject({ question: QUESTION, choices: ['pick', 'feedback', 'no'] });
    }
  });

  it('still takes an approval request with no question', () => {
    const { question: _question, ...plain } = asked;
    expect(decodeFrame(event({ ...plain, choices: ['yes', 'no'] })).ok).toBe(true);
  });

  it('takes 2 to 6 options, and refuses 1 or 7', () => {
    const options = (n: number) => Array.from({ length: n }, (_, i) => `Option ${i + 1}`);
    for (const n of [2, 6]) expect(decodeFrame(withQuestion({ text: 'Which?', options: options(n) })).ok).toBe(true);
    for (const n of [0, 1, 7]) {
      expect(decodeFrame(withQuestion({ text: 'Which?', options: options(n) })).ok, `${n} options`).toBe(false);
    }
  });

  it('refuses an empty or over-long question text, and an empty or over-long option', () => {
    const { questionChars, optionChars } = QUESTION_LIMITS;
    const bad: Array<[string, unknown]> = [
      ['an empty text', { text: '', options: QUESTION.options }],
      ['an over-long text', { text: 'q'.repeat(questionChars + 1), options: QUESTION.options }],
      ['an empty option', { text: QUESTION.text, options: ['SQLite', ''] }],
      ['an over-long option', { text: QUESTION.text, options: ['SQLite', 'o'.repeat(optionChars + 1)] }],
      // The caps count UTF-16 units, as headText cuts: an emoji is two, so this is one over, not at the cap.
      ['a text one unit over with an emoji', { text: `${'q'.repeat(questionChars - 1)}😀`, options: QUESTION.options }],
      [
        'an option one unit over with an emoji',
        { text: QUESTION.text, options: ['SQLite', `${'o'.repeat(optionChars - 1)}😀`] },
      ],
    ];
    for (const [what, question] of bad) expect(decodeFrame(withQuestion(question)).ok, what).toBe(false);
    const atCaps = { text: 'q'.repeat(questionChars), options: ['o'.repeat(optionChars), 'b'] };
    expect(decodeFrame(withQuestion(atCaps)).ok).toBe(true);
  });

  // The engine only ever sends a question readQuestion made, so the bounds must never refuse one of those.
  it('takes every question readQuestion gives, at the caps and where a cap falls on an emoji', () => {
    const { questionChars, optionChars } = QUESTION_LIMITS;
    const sent = [
      // Longer than the caps: cut to exactly the cap.
      { question: 'q'.repeat(questionChars + 50), options: ['o'.repeat(optionChars + 50), 'b'] },
      // Ends in an emoji that fits exactly.
      { question: `${'q'.repeat(questionChars - 2)}😀`, options: [`${'o'.repeat(optionChars - 2)}😀`, 'b'] },
      // The cap falls inside an emoji: cut one short, never half a character.
      {
        question: `${'q'.repeat(questionChars - 1)}😀 and more`,
        options: [`${'o'.repeat(optionChars - 1)}😀 and more`, 'b'],
      },
      { question: '?', options: ['a', 'b'] },
    ];
    const lengths = sent.map((args) => {
      const read = readQuestion(args);
      if ('error' in read) throw new Error(read.error);
      const result = decodeFrame(withQuestion(read.question));
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return [read.question.text.length, read.question.options[0].length];
    });
    expect(lengths).toEqual([
      [questionChars, optionChars],
      [questionChars, optionChars],
      [questionChars - 1, optionChars - 1],
      [1, 1],
    ]);
  });

  it('refuses a question with an unknown field, a missing one or the wrong type', () => {
    const bad: unknown[] = [
      { ...QUESTION, recommended: 1 },
      { text: QUESTION.text },
      { options: QUESTION.options },
      { text: 7, options: QUESTION.options },
      { text: QUESTION.text, options: ['SQLite', 2] },
      { text: QUESTION.text, options: 'SQLite' },
      'Which backend?',
      null,
      [],
    ];
    for (const question of bad) expect(decodeFrame(withQuestion(question)).ok, JSON.stringify(question)).toBe(false);
  });

  it('takes a pick as an answer: a whole option number from 1 up, alone in its object', () => {
    for (const pick of [1, 6]) expect(decodeFrame(answer({ pick })).ok, String(pick)).toBe(true);
    for (const bad of [
      { pick: 0 },
      { pick: -1 },
      { pick: 1.5 },
      { pick: '1' },
      { pick: null },
      { pick: 1, feedback: 'x' },
    ]) {
      const result = decodeFrame(answer(bad));
      expect(result.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('says what an answer may be when it is none of them, the pick included', () => {
    const result = decodeFrame(answer({ pick: 'first' }));
    expect(result.ok === false && result.message).toContain('{"pick": number}');
  });

  it('lets approval.answered say which option was picked', () => {
    const picked = decodeFrame(event({ kind: 'approval.answered', decisionId: 'd1', answer: { pick: 2 } }));
    expect(picked.ok, JSON.stringify(picked)).toBe(true);
    expect(decodeFrame(event({ kind: 'approval.answered', decisionId: 'd1', answer: { pick: 2.5 } })).ok).toBe(false);
  });

  it('lets a question say that several options may be ticked, and offer that answer (1.31)', () => {
    const many = { ...asked, question: { ...QUESTION, multiple: true }, choices: ['picks', 'feedback', 'no'] };
    const result = decodeFrame(event(many));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok && result.frame.kind === 'event') expect(result.frame.controller).toEqual(many);
    // Left out for a single question, never false: one form for each kind.
    for (const multiple of [false, 'true', 1, null])
      expect(decodeFrame(withQuestion({ ...QUESTION, multiple })).ok, String(multiple)).toBe(false);
  });

  it('takes ticked options as an answer: different numbers from 1 up, the words beside them, and nothing else', () => {
    const good = [{ options: [1] }, { options: [3, 1] }, { options: [2], words: 'bigger fonts' }];
    for (const picks of good) {
      expect(decodeFrame(answer({ picks })).ok, JSON.stringify(picks)).toBe(true);
      const settled = decodeFrame(event({ kind: 'approval.answered', decisionId: 'd1', answer: { picks } }));
      expect(settled.ok, JSON.stringify(picks)).toBe(true);
      if (settled.ok && settled.frame.kind === 'event')
        expect(settled.frame.controller).toMatchObject({ answer: { picks } });
    }
    for (const bad of [
      { picks: { options: [] } },
      { picks: { options: [1, 1] } },
      { picks: { options: [0] } },
      { picks: { options: [1.5] } },
      { picks: { options: ['1'] } },
      { picks: { options: '1' } },
      { picks: { words: 'bigger fonts' } },
      { picks: { options: [1], words: 7 } },
      { picks: { options: [1], words: null } },
      { picks: { options: [1], extra: true } },
      { picks: [1] },
      { picks: { options: [1] }, pick: 1 },
      { picks: { options: [1] }, words: 'x' },
    ])
      expect(decodeFrame(answer(bad)).ok, JSON.stringify(bad)).toBe(false);
  });

  it('says that ticked options may be an answer when it is none of them, and what is wrong with a list of them', () => {
    const message = (value: unknown) => {
      const result = decodeFrame(answer(value));
      return result.ok ? 'taken' : result.message;
    };
    for (const value of [{ pick: 'first' }, { picks: { options: '1' } }, 'maybe'])
      expect(message(value), JSON.stringify(value)).toContain('{"picks": {"options": [number], "words"?: text}}');
    for (const options of [[], [1, 1], [0]])
      expect(message({ picks: { options } }), JSON.stringify(options)).toContain(
        'must be one or more different option numbers, counted from 1',
      );
  });
});

describe('size limit', () => {
  it('accepts a frame of exactly MAX_FRAME_BYTES bytes', () => {
    const line = paddedEventLine(MAX_FRAME_BYTES);
    expect(Buffer.byteLength(line, 'utf8')).toBe(MAX_FRAME_BYTES);
    expect(decodeFrame(line).ok).toBe(true);
  });

  it('refuses a frame one byte over with tooLarge', () => {
    const line = paddedEventLine(MAX_FRAME_BYTES + 1);
    expect(Buffer.byteLength(line, 'utf8')).toBe(MAX_FRAME_BYTES + 1);
    const result = decodeFrame(line);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('tooLarge');
  });
});

describe('LineSplitter', () => {
  const frame = JSON.stringify({ kind: 'log', level: 'info', text: 'café 🐦' });

  it('yields one line when a multibyte frame is split at every byte offset', () => {
    const bytes = encoder.encode(`${frame}\n`);
    for (let cut = 1; cut < bytes.length; cut++) {
      const splitter = new LineSplitter();
      const out = [...splitter.push(bytes.subarray(0, cut)), ...splitter.push(bytes.subarray(cut))];
      expect(out, `cut at ${cut}`).toEqual([{ line: frame }]);
    }
  });

  it('yields two lines from two frames in one chunk', () => {
    const splitter = new LineSplitter();
    const out = splitter.push(encoder.encode(`${frame}\n${frame}\n`));
    expect(out).toEqual([{ line: frame }, { line: frame }]);
  });

  it('skips empty lines and strips a trailing carriage return', () => {
    const splitter = new LineSplitter();
    expect(splitter.push(encoder.encode(`\n${frame}\r\n\n`))).toEqual([{ line: frame }]);
  });

  it('emits one tooLarge for an oversized line and recovers at the next newline', () => {
    const splitter = new LineSplitter();
    const big = splitter.push(new Uint8Array(MAX_FRAME_BYTES + 10).fill(0x61));
    expect(big).toEqual([{ error: 'tooLarge' }]);
    const next = splitter.push(encoder.encode(`\nstill junk\n${frame}\n`));
    expect(next).toEqual([{ line: 'still junk' }, { line: frame }]);
  });

  it('flushes a final line that has no newline on end()', () => {
    const splitter = new LineSplitter();
    expect(splitter.push(encoder.encode(frame))).toEqual([]);
    expect(splitter.end()).toEqual([{ line: frame }]);
  });
});

describe('decodeFrame never throws', () => {
  it.each(['', '{', 'null', '[]', '"x"', '{"kind":"event"}'])('returns a failure for %j', (input) => {
    expect(() => decodeFrame(input)).not.toThrow();
    expect(decodeFrame(input).ok).toBe(false);
  });
});

describe('hello compatibility', () => {
  it('reports a major mismatch as incompatible, naming both majors', () => {
    const line = JSON.stringify({
      kind: 'hello',
      protocol: { major: 2, minor: 0 },
      client: { name: 'app', version: '1' },
      requires: [],
    });
    const result = decodeFrame(line);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('incompatible');
      expect(result.message).toContain('speaks desktop protocol 2');
      expect(result.message).toContain('speaks 1');
    }
  });
});

describe('the assistant (1.33)', () => {
  const digest = 'd'.repeat(64);
  const asked = (method: string, params: unknown) =>
    decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r1', method: `assistant.${method}`, params }));
  const ok = (method: string, params: unknown) => asked(method, params).ok;
  const said = 'Quail may send mail to ana@example.com by itself.';

  it('allows one thing at a time: a row, a standing yes that ended, or a starter with its place', () => {
    expect(ok('allow', { effect: 41 })).toBe(true);
    expect(ok('allow', { grant: 3, said })).toBe(true);
    expect(ok('allow', { starter: 'friend', place: 'ana@example.com', said })).toBe(true);
    expect(ok('allow', {})).toBe(false);
    expect(ok('allow', { effect: 41, grant: 3 })).toBe(false);
    expect(ok('allow', { effect: 41, place: 'ana@example.com' })).toBe(false);
  });

  it('takes one passkey at a time, to believe it or to forget it', () => {
    expect(ok('phone', { believe: 'cGFzc2tleQ' })).toBe(true);
    expect(ok('phone', { forget: 'cGFzc2tleQ' })).toBe(true);
    expect(ok('phone', {})).toBe(false);
    expect(ok('phone', { believe: 'a', forget: 'a' })).toBe(false);
    expect(ok('phone', { believe: '' })).toBe(false);
  });

  it('sets where the owner leaves from with how they travel, or neither', () => {
    const day = { outcome: 'day', choice: 'yes', said };
    expect(ok('setUp', day)).toBe(true);
    expect(ok('setUp', { ...day, from: '1 Example Street', by: 'car' })).toBe(true);
    expect(ok('setUp', { ...day, from: '1 Example Street' })).toBe(false);
    expect(ok('setUp', { ...day, by: 'car' })).toBe(false);
    expect(ok('setUp', { ...day, from: '1 Example Street', by: 'boat' })).toBe(false);
    expect(ok('setUp', { ...day, choice: 'maybe' })).toBe(false);
  });

  it('refuses a name in an edit that would be dropped without a word, so the owner never says yes to less', () => {
    const answer = (edit: string) =>
      decodeFrame(
        `{"kind":"request","requestId":"r1","method":"assistant.answer","params":{"id":1,"digest":"${digest}","answer":"yes","edit":${edit}}}`,
      );
    expect(answer('{"text":"Yes, Friday."}').ok).toBe(true);
    expect(answer('{"__proto__":{"text":"Yes, Friday."}}')).toMatchObject({ ok: false, code: 'invalid' });
    expect(answer('{"constructor":"x"}').ok).toBe(false);
  });

  it('says in a sentence what the owner typed too much of', () => {
    expect(asked('mailSetup', { address: 'a'.repeat(321), password: 'x' })).toMatchObject({
      message: 'An address can be at most 320 characters. Shorten it and try again.',
    });
    expect(asked('receipts', { find: 'a'.repeat(201) })).toMatchObject({ ok: false });
  });

  it('never puts what the owner typed as their password into the refusal of it', () => {
    const wrong = asked('mailSetup', { address: 'me@example.com', password: 'a secret', port: 993 });
    expect(wrong.ok).toBe(false);
    expect(JSON.stringify(wrong)).not.toContain('a secret');
  });

  it('carries a card as the tool that asks makes it', () => {
    type Shown = Extract<Frame, { kind: 'event' }>['controller'] & { kind: 'approval.requested' };
    expectTypeOf<EffectShown>().toExtend<NonNullable<Shown['shown']>>();
  });

  it('names every source and every permission there is, and no other', () => {
    type Params<M extends `assistant.${string}`> = Extract<Frame, { kind: 'request'; method: M }>['params'];
    expectTypeOf<Params<'assistant.refresh'>['source']>().toEqualTypeOf<SourceName>();
    expectTypeOf<Params<'assistant.permission'>['name']>().toEqualTypeOf<PermissionName>();
    expectTypeOf<Params<'assistant.setUp'>['outcome']>().toEqualTypeOf<Outcome['name']>();
  });
});

describe('the pictures drawn on this Mac (1.35)', () => {
  const draw = (over: object) => {
    const params = { prompt: 'an owl', shape: 'square', quality: 'quick', ...over };
    return decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r'.repeat(64), method: 'pictures.draw', params }));
  };

  it('takes the longest words with the largest picture in one frame', () => {
    const prompt = '\u0001'.repeat(PICTURE_LIMITS.promptChars);
    const image = 'A'.repeat(PICTURE_LIMITS.imageChars);
    expect(draw({ prompt, from: { image } }).ok).toBe(true);
    expect(draw({ from: { image: `${image}A` } })).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('takes the sizes there are, and a drawing without one (1.38)', () => {
    for (const megapixels of [undefined, 1, 2, 4]) expect(draw({ megapixels, quality: 'max' }).ok).toBe(true);
    for (const megapixels of [3, 64, '4']) expect(draw({ megapixels }).ok).toBe(false);
  });

  it('says in a sentence what is wrong with the words', () => {
    expect(draw({ prompt: '' })).toMatchObject({ message: 'Say what to draw.' });
    expect(draw({ prompt: 'a'.repeat(PICTURE_LIMITS.promptChars + 1) })).toMatchObject({
      message: 'What to draw can be at most 8,000 characters. Shorten it and try again.',
    });
  });

  it('takes no picture that is not in base64', () => {
    for (const image of ['', 'data:image/png;base64,iVBORw0KGgo=', '/Users/me/photo.png?'])
      expect(draw({ from: { image } }).ok, image).toBe(false);
  });
});
