import { z } from 'zod';
import { NO_ANSWER, optionList, questionText } from '../interaction/question';
import { defineTool, traitsFor } from './registry';

/** The tool's name, for the code that treats its calls apart: the tool runner asks, and subagents never get it. */
export const ASK_USER = 'ask_user';

/**
 * Lets the model put one multiple-choice question to the user and wait for the answer. The tool runner handles the call
 * itself (ToolRunner.run), before permissions and hooks, since the answer comes from the turn's approver and no rule
 * or auto mode may give it: `run` here is reached only by a caller with no runner, and says that nobody answered.
 *
 * The schema the model is told is flat: a string, an array of strings and one optional flag. `options` also takes the
 * shapes a local model sends in its place (one string with an option per line, numbers): optionList turns them into a
 * list before validation, which the JSON schema does not show.
 */
export const askUserTool = defineTool({
  name: ASK_USER,
  description:
    'Ask the user to choose when a decision is their preference and the project does not answer it. Give one question and 2 to 4 options, one short line each, your recommendation first. Set multiple to true when they may choose more than one (which features to add). The user can also type their own answer. Do not use it for things you can find out by reading files.',
  schema: z.object({
    question: z.string().describe('The question, in one sentence'),
    options: z
      .preprocess(optionList, z.array(z.string()))
      .describe('2 to 4 options, one short line each, the one you recommend first'),
    multiple: z.boolean().optional().describe('true when the user may choose more than one option'),
  }),
  risk: 'safe',
  traits: traitsFor({ planMode: 'shown' }),
  // The question as the box showed it. The runner labels an asked call with the same text; this is for a call
  // refused before it gets there and for one replayed from a saved conversation, whose arguments are the raw ones.
  label: (a) => questionText(a.question),
  async run() {
    return { output: NO_ANSWER, summary: 'no answer' };
  },
});
