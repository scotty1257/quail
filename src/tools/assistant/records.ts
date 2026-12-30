import type { BackgroundRun } from '../../autonomy/background';
import { OPENS } from '../../interaction/pipedtext';
import type { RunnerName } from '../../keeper/types';
import type { ToolResult } from '../registry';

/**
 * What the tools of a background session share that keep the run's own record (ToolTraits.runRecord): who the run is
 * for, and how a stranger's words are shown to the model. The tools themselves are in the files beside this one.
 */

/** Why a call is refused in a chat or a schedule's run: only a run that quail started itself has a record to keep. */
export const ONLY_IN_THE_BACKGROUND = 'Only work quail does by itself can do this. Go on without it.';

/** The answer in a session that quail didn't start itself. */
export const NOT_HERE: ToolResult = { output: ONLY_IN_THE_BACKGROUND, isError: true, summary: 'not here' };

/** The feature whose rows a run's questions and waits are: the keeper wakes it when they come to something. */
export function runnerOf({ purpose, mission }: Pick<BackgroundRun, 'purpose' | 'mission'>): RunnerName | undefined {
  if (mission) return 'missions';
  switch (purpose) {
    case 'initiative':
      return 'initiative';
    case 'mission':
    case 'research':
      return 'missions';
    case 'demonstration':
      return 'demonstration';
    case 'tidy':
      return 'tidy';
    case 'draft':
      return undefined;
  }
}

/** A refusal, worded for the model: it corrects its call. */
export const refused = (output: string, summary = 'bad arguments'): ToolResult => ({ output, isError: true, summary });

/**
 * A text somebody else wrote, between <item> and </item>: no sign a model can read as the start of a tag is left in it,
 * so it can end no item and begin none.
 */
export const inItem = (text: string): string => `<item>\n${text.replace(OPENS, '[')}\n</item>`;
