import type { Message } from 'ollama';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../src/agent/events';
import { canonicalMessage, type StoredMessage, shownEffect } from '../src/agent/request';
import type { EffectShown } from '../src/autonomy/effect';
import { approvalFrame } from '../src/engine/host';
import { acceptedAnswers, approvalChoices } from '../src/interaction/approvals';
import type { EffectView } from '../src/interaction/assistant';
import type { Block } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import { replayedResults, replayFrames } from '../src/interaction/replay';
import type { ToolDef } from '../src/tools/registry';
import { previewKind, previewRows } from '../src/ui/approvalbox';
import { approvalCode, approvalQuestion } from '../web/src/approval';
import { effectIdsIn, idsToAsk, type Receipts, receiptLine } from '../web/src/receipts';
import { ApprovalCard } from '../web/src/views/ApprovalCard';
import { Transcript } from '../web/src/views/Transcript';

/**
 * A card for an act in a chat shows what would happen, all of it, on every surface; and the row afterwards has what
 * came of it and its Undo, also in a conversation opened again (spec-autonomy 1.6 and 8.1).
 */

const HIDDEN = '\u202e';
const WRITTEN = '\\u202e';

const EVENT: EffectShown = {
  title: 'Add an event: Dentist',
  rows: [
    { label: 'Calendar', value: 'Home' },
    { label: 'When', value: 'Thursday 31 December 2026, 14:00' },
    { label: 'How long', value: '45 minutes' },
  ],
};

/** A card with something nobody can see in each of its parts. */
const SNEAKY: EffectShown = {
  title: `Send a mail to ana@example.com${HIDDEN}`,
  rows: [
    { label: 'To', value: `ana@example.com${HIDDEN}` },
    { label: 'Subject', value: `Thursday${HIDDEN}` },
  ],
  body: `Thursday works.${HIDDEN}\nSee you then.\n\nScott`,
  files: [
    { name: `plan${HIDDEN}.txt`, path: '/Users/ana/plan.txt', size: 2400, sha256: 'ab', start: `Day one${HIDDEN}` },
  ],
};

const tool = { name: 'reminders' } as ToolDef;
const request = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  tool,
  label: 'add_event Dentist',
  args: { action: 'add_event', title: 'Dentist', when: '2026-12-31 14:00', minutes: 45 },
  risk: 'write',
  preview: 'Add an event: Dentist\nCalendar: Home',
  shown: EVENT,
  ...over,
});

const frameOf = (req: ApprovalRequest) => approvalFrame(req, 'd1', acceptedAnswers(req));
const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"');

describe('the card of an act', () => {
  it('goes to every client in place of the arguments and the preview', () => {
    const frame = frameOf(request());
    expect(frame.shown).toEqual(EVENT);
    expect(frame).not.toHaveProperty('args');
    expect(frame).not.toHaveProperty('preview');
  });

  it('keeps the arguments and the preview of a call that is no act', () => {
    const frame = frameOf(request({ shown: undefined }));
    expect(frame).not.toHaveProperty('shown');
    expect(frame.preview).toBe('Add an event: Dentist\nCalendar: Home');
  });

  it('writes out what nobody can see, field by field, and carries nothing else', () => {
    const shown = frameOf(request({ shown: { ...SNEAKY, extra: 'x' } as EffectShown })).shown;
    expect(shown).toEqual({
      title: `Send a mail to ana@example.com${WRITTEN}`,
      rows: [
        { label: 'To', value: `ana@example.com${WRITTEN}` },
        { label: 'Subject', value: `Thursday${WRITTEN}` },
      ],
      body: `Thursday works.${WRITTEN}\nSee you then.\n\nScott`,
      files: [
        {
          name: `plan${WRITTEN}.txt`,
          path: '/Users/ana/plan.txt',
          size: 2400,
          sha256: 'ab',
          start: `Day one${WRITTEN}`,
        },
      ],
    });
    expect(JSON.stringify(shown)).not.toContain(HIDDEN);
  });

  it('is drawn whole in the terminal, hiding nothing', () => {
    const req = request({ shown: SNEAKY });
    expect(previewKind(req)).toBe('shown');
    const rows = previewRows(req, 60).join('\n');
    for (const part of ['To', 'ana@example.com', 'Subject', 'Thursday works.', 'See you then.', 'Scott', 'Day one'])
      expect(rows).toContain(part);
    expect(rows).toContain(`plan${WRITTEN}.txt`);
    expect(rows).not.toContain(HIDDEN);
    // Two rows, the text, the file's row, the line over its start and the start: the title is the box's heading.
    expect(rows.split(WRITTEN)).toHaveLength(7);
  });

  it('names its calendar, its time and its length, in the terminal and on the page', () => {
    const terminal = previewRows(request(), 80).join('\n');
    const page = textOf(cardHtml(approvalBlock(frameOf(request()))));
    for (const shown of [terminal, page])
      for (const part of ['Calendar', 'Home', 'When', 'Thursday 31 December 2026, 14:00', 'How long', '45 minutes'])
        expect(shown).toContain(part);
    expect(page).toContain('Add an event: Dentist');
  });

  it('is drawn whole on the page, with its title as the question and no arguments', () => {
    const block = approvalBlock(frameOf(request({ shown: SNEAKY })));
    const html = cardHtml(block);
    const page = textOf(html);
    for (const part of ['To', 'ana@example.com', 'Subject', 'See you then.', 'Scott', 'Day one', '2 KB'])
      expect(page).toContain(part);
    expect(html).toContain('<dl');
    expect(html).toContain('Thursday works.\\u202e\nSee you then.\n\nScott');
    expect(html).not.toContain(HIDDEN);
    expect(html).not.toContain('add_event');
    expect(approvalQuestion(block, undefined)).toBe(`Send a mail to ana@example.com${WRITTEN}`);
    // What a screen reader is told of the card holds every row too.
    expect(approvalCode(block)).toContain(`Subject: Thursday${WRITTEN}`);
  });
});

const cardHtml = (block: Extract<Block, { kind: 'approval' }>) =>
  renderToStaticMarkup(createElement(ApprovalCard, { block, onAnswer: async () => true, autoFocus: false }));

/** The block a page makes of a frame. */
function approvalBlock(frame: ReturnType<typeof frameOf>): Extract<Block, { kind: 'approval' }> {
  const { kind: _, ...rest } = frame;
  return { id: 't:1', kind: 'approval', turnId: 't', ...rest };
}

describe('the answers to a card', () => {
  it('offer no "always" and no "don\'t ask again" for a request with a reason', () => {
    const asks = approvalChoices({
      tool,
      args: {},
      reason: 'other people may see the list Groceries',
      rule: 'reminders',
    });
    expect(asks.map((c) => c.answer)).toEqual(['yes', 'feedback']);
  });

  it('name reminders and events for the session, and the project rule, when nothing asks each time', () => {
    const labels = approvalChoices({ tool, args: {}, rule: 'reminders' }).map((c) => c.label);
    expect(labels).toEqual([
      'Yes',
      "Yes, and don't ask again for reminders and events this session",
      'Yes, and always allow reminders in this project',
      'No, tell quail what to do instead',
    ]);
  });
});

describe('the row of what an act did', () => {
  const stored = (effect: unknown, effectKey: unknown = 'k41'): Message[] => [
    { role: 'user', content: 'put the dentist on Thursday at two', kind: 'typed' } as Message,
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'reminders', arguments: { action: 'add_event' } } }],
    },
    {
      role: 'tool',
      content: 'Added to the calendar Home: Dentist.',
      tool_name: 'reminders',
      effect,
      effectKey,
    } as StoredMessage,
  ];

  it('is kept beside the result, and never goes to the model', () => {
    const [, , result] = stored(41);
    expect(shownEffect(result)).toEqual({ effect: 41, effectKey: 'k41' });
    expect(canonicalMessage(result)).toEqual({
      role: 'tool',
      content: 'Added to the calendar Home: Dentist.',
      tool_name: 'reminders',
    });
  });

  it.each([0, -3, 1.5, '41', null])('names no row when it is %j', (effect) => {
    expect(shownEffect(stored(effect)[2])).toBeUndefined();
  });

  it.each(['missing', null, '', 41])(
    'names no row when its key is %j: nothing could tell it from a later row',
    (key) => {
      const messages = stored(41, key);
      if (key === 'missing') delete (messages[2] as StoredMessage).effectKey;
      expect(shownEffect(messages[2])).toBeUndefined();
      expect(replayedResults(messages, 1)[0]).not.toHaveProperty('effect');
    },
  );

  it('is there again in a conversation opened again, for the terminal and the page', () => {
    expect(replayedResults(stored(41), 1)[0]).toMatchObject({ effect: 41, effectKey: 'k41' });
    const frames = replayFrames(stored(41), []).map(({ body }, i) => ({ seq: i + 1, ...body }));
    const blocks = replay(frames).blocks;
    expect(blocks.find((b) => b.kind === 'tool')).toMatchObject({ effect: 41 });
    expect(effectIdsIn(blocks)).toEqual([41]);
  });
});

const view = (over: Partial<EffectView> = {}): EffectView => ({
  id: 41,
  digest: 'x',
  kind: 'event.add',
  shown: EVENT,
  state: 'done',
  because: [],
  receipt: 'Added to the calendar Home: Dentist, Thursday 31 December 2026, 14:00, 45 minutes.',
  at: 0,
  can: ['takeBack'],
  ...over,
});

const effectBlock: Block = {
  id: 't:3',
  kind: 'tool',
  turnId: 't',
  callId: 'c1',
  name: 'reminders',
  label: 'add_event Dentist',
  state: 'done',
  summary: 'added',
  effect: 41,
};

const page = (receipts: Receipts | undefined, mode: string) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      blocks: [{ id: 't:1', kind: 'user', turnId: 't', text: 'put the dentist on Thursday' }, effectBlock],
      onAnswer: async () => true,
      mode,
      receipts,
    }),
  );

const receipts = (v: EffectView): Receipts => ({ views: new Map([[v.id, v]]), takeBack: async () => 'Put back.' });

describe('the line of an act on the page', () => {
  it.each(['chat', 'work'])('has the receipt and Undo in %s mode', (mode) => {
    const html = page(receipts(view()), mode);
    expect(textOf(html)).toContain(
      'Added to the calendar Home: Dentist, Thursday 31 December 2026, 14:00, 45 minutes.',
    );
    expect(html).toMatch(/<button[^>]*class="effect-undo"[^>]*>Undo<\/button>/);
  });

  it('says Put back, with no button, for a row undone last week', () => {
    const html = page(receipts(view({ state: 'undone', can: [], at: Date.now() - 7 * 86_400_000 })), 'chat');
    expect(textOf(html)).toContain('Put back: Add an event: Dentist.');
    expect(html).not.toContain('effect-undo');
  });

  it('is not drawn before the engine has said what came of it', () => {
    expect(page(undefined, 'chat')).not.toContain('effect-line');
    expect(page({ views: new Map(), takeBack: async () => '' }, 'chat')).not.toContain('effect-line');
  });

  it('offers Stop for one that waits for its time, and nothing for one that can no longer be taken back', () => {
    expect(receiptLine(view({ state: 'held' }))).toMatchObject({ button: 'Stop' });
    expect(receiptLine(view({ can: [] }))).not.toHaveProperty('button');
    expect(receiptLine(view({ state: 'failed', why: 'Calendar said no.', can: [] }))).toEqual({
      text: 'Not done: Add an event: Dentist. Calendar said no.',
    });
  });

  it('asks the engine once for each row, as many at a time as it takes', () => {
    const many = Array.from({ length: 120 }, (_, i) => i + 1);
    expect(idsToAsk(many, new Set()).map((g) => g.length)).toEqual([50, 50, 20]);
    expect(idsToAsk([1, 2, 3], new Set([1, 3]))).toEqual([[2]]);
    expect(idsToAsk([1], new Set([1]))).toEqual([]);
  });
});
