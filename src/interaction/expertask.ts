import { legible } from './approvalargs';

/**
 * What the owner is asked to allow when the model puts a question to the expert (ask_expert). The tool writes it as one
 * text, which every card draws as it is, and the page's announcer takes that apart again to say it. No Node here: the
 * page reads this module too.
 */
export interface ExpertAsk {
  /** The hosted model that would get it all. */
  model: string;
  /** Each file on one line: its name, why it needs a yes of its own, its size. */
  files: readonly string[];
  question: string;
}

const TO = /^To (.*), a hosted model$/;
const FILE = '- ';
const QUESTION = '\n\nThe question:\n';

/**
 * The text for the card. The files stand before the question, which can be long, so nothing in it can pass for one of
 * them. What can't be seen is written out, and long blank stretches are counted: they push the rest out of view.
 */
export function expertAsk({ model, files, question }: ExpertAsk): string {
  const listed = files.length ? ['With these files:', ...files.map((file) => FILE + file)] : ['With no files.'];
  return legible([`To ${model}, a hosted model`, '', ...listed].join('\n') + QUESTION + question.trim());
}

/** What expertAsk wrote, taken apart; undefined for a text it didn't write. */
export function readExpertAsk(text: string): ExpertAsk | undefined {
  // The first one is quail's: a model's name and a file's are on one line each.
  const at = text.indexOf(QUESTION);
  const [to, ...listed] = text.slice(0, Math.max(at, 0)).split('\n');
  const model = TO.exec(to)?.[1];
  if (model === undefined) return undefined;
  const files = listed.filter((line) => line.startsWith(FILE)).map((line) => line.slice(FILE.length));
  return { model, files, question: text.slice(at + QUESTION.length) };
}
