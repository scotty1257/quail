import type { Kind } from '../../autonomy/kinds';
import { writeFileTool } from '../edit';
import { memoryTool, notesHere, todosTool } from '../personal';
import type { ToolDef } from '../registry';
import { runCommandTool } from '../shell';
import { mailTool } from './mail';
import { assistantRemindersTool } from './reminders';

const EFFECT_TOOLS: ReadonlyMap<string, ToolDef> = new Map(
  [todosTool, memoryTool, assistantRemindersTool, mailTool, writeFileTool, runCommandTool].map((tool) => [
    tool.name,
    tool,
  ]),
);

/**
 * The tool a saved effect's name means. Not builtinTool(): two tools are called `notes` and two `reminders`, and it knows
 * the first one defined. The wider `reminders` reads what either wrote (test/effect-tools.test.ts). Of `notes` a machine
 * only ever has one.
 */
export function effectTool(name: string): ToolDef | undefined {
  return name === 'notes' ? notesHere() : EFFECT_TOOLS.get(name);
}

/** What the owner may change on a card, by kind. A kind that isn't here has no Change it. */
export interface EditField {
  /** The argument it sets. */
  name: string;
  label: string;
  type: 'line' | 'text' | 'when' | 'minutes' | 'inputs';
}

const TITLE: EditField = { name: 'title', label: 'Title', type: 'line' };
const WHEN: EditField = { name: 'when', label: 'When', type: 'when' };
const MINUTES: EditField = { name: 'minutes', label: 'How long', type: 'minutes' };
const NOTES: EditField = { name: 'notes', label: 'Notes', type: 'text' };
const TEXT: EditField = { name: 'text', label: 'Text', type: 'text' };

const EVENT = [TITLE, WHEN, MINUTES, { name: 'place', label: 'Place', type: 'line' }, NOTES] as const;
const MAIL = [
  { name: 'subject', label: 'Subject', type: 'line' },
  TEXT,
  { name: 'at', label: 'Goes out at', type: 'when' },
] as const;

/**
 * Who gets it and where it lands are never here: that would be another effect, with another key, so the owner says No
 * and asks for it. A mail has `subject` when it is no reply, and `at` when a time was set: what the saved call doesn't
 * have isn't offered.
 */
export const EDITABLE: Partial<Record<Kind, readonly EditField[]>> = {
  'reminder.add': [TITLE, WHEN, NOTES],
  'event.add': EVENT,
  'event.invite': EVENT,
  'event.move': [WHEN, MINUTES],
  'note.add': [TITLE, TEXT],
  'mail.draft': MAIL,
  'mail.send': MAIL,
  'mail.sendFiles': MAIL,
  'message.send': [TEXT],
};
