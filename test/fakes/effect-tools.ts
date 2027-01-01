import { z } from 'zod';
import type { EffectDraft, FileShown } from '../../src/autonomy/effect';
import { defineTool, type ToolContext, type ToolDef, type ToolResult } from '../../src/tools/registry';

/**
 * Tools whose calls are effects of kinds that quail has no tool for yet. A test file puts them beside quail's own:
 *
 *   vi.mock('../src/tools/assistant/effecttools', async (real) =>
 *     (await import('./fakes/effect-tools')).withFakeTools(await real()),
 *   );
 */

/** What the fake tools say of every call, until calm(). */
export const mood: {
  /** Another card for the same call, as a newer quail could give. */
  title?: string;
  asks?: string;
  refusal?: ToolResult;
  alwaysAsk?: string;
  until?: number;
  /** Who gets a mail beside the one it names, as when a list has another member by now. */
  also?: string;
  /** The files of a mail, read anew each time it is asked. */
  files?: () => FileShown[] | undefined;
  /** What each was asked with. */
  asked: ToolContext[];
} = { asked: [] };

export function calm(): void {
  for (const key of Object.keys(mood)) Reflect.deleteProperty(mood, key);
  mood.asked = [];
}

const draft = (ctx: ToolContext, own: EffectDraft): EffectDraft => {
  mood.asked.push(ctx);
  const { title = own.shown.title, asks, until } = mood;
  return { ...own, shown: { ...own.shown, title }, asks: asks ?? own.asks, until };
};

const about = {
  risk: 'write' as const,
  refusal: async () => mood.refusal,
  alwaysAsk: () => mood.alwaysAsk,
  run: async () => ({ output: 'It ran past its row.', isError: true }),
};

/** A mail with this text is asked about each time, whatever the owner allows. */
export const ASKED_ABOUT = 'Outside.';
/** One with this text goes to Bob as well, and one with the other lands at another place. No real tool does that. */
export const COPIED_TO_BOB = 'With a copy to Bob.';
export const ELSEWHERE_THEN = 'To another place.';

const mail = defineTool({
  ...{ ...about, name: 'mail', description: 'Sends a mail.' },
  schema: z.object({ to: z.string(), subject: z.string().optional(), text: z.string(), at: z.string().optional() }),
  effect: ({ to, subject, text, at }, ctx) => {
    if (!text.trim()) return { problem: 'Write a text first.' };
    if (at !== undefined && Number.isNaN(Date.parse(at))) return { problem: `"${at}" doesn't exist on the calendar.` };
    const copies = text === COPIED_TO_BOB ? ['bob@example.com'] : [];
    const recipients = [...to.split(','), ...copies, ...(mood.also ? [mood.also] : [])];
    const scope = text === ELSEWHERE_THEN ? 'to:another place' : `to:${to}`;
    const files = mood.files?.();
    return draft(ctx, {
      ...{ kind: 'mail.send', scope, recipients, notBefore: at === undefined ? undefined : Date.parse(at) },
      shown: {
        ...{ title: `Send a mail to ${to}`, rows: [{ label: 'Subject', value: subject ?? '' }], body: text },
        ...(files && { files }),
      },
      ...(text === ASKED_ABOUT && { asks: 'it names a place outside' }),
    });
  },
});

const reminders = defineTool({
  ...{ ...about, name: 'reminders', description: 'Adds a reminder.' },
  schema: z.object({ list: z.string(), title: z.string(), when: z.string().optional() }),
  effect: ({ list, title }, ctx) =>
    draft(ctx, {
      ...{ kind: 'reminder.add', scope: `list:${list}`, recipients: [] },
      shown: { title: `Add a reminder: ${title}`, rows: [{ label: 'List', value: list }] },
    }),
});

const FAKES = new Map<string, ToolDef>([mail, reminders].map((tool) => [tool.name, tool as unknown as ToolDef]));

/** src/tools/assistant/effecttools as it is, with these tools in it. */
export const withFakeTools = <T extends { effectTool(name: string): ToolDef | undefined }>(real: T): T => ({
  ...real,
  effectTool: (name: string) => FAKES.get(name) ?? real.effectTool(name),
});
