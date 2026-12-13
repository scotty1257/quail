/**
 * What earns a memory. One wording, given to every model that can save one: the memory tool's description, the chat
 * prompt and automatic capture's extraction prompt. Written for a small local model: a short list, no judgement words.
 * The text is fixed, so the system prompt and the tool schemas stay byte-identical across turns.
 */
export const WORTH_SAVING =
  'who they are, a standing preference, a relationship, a routine, a goal or a long-running project';

/** What never earns one. Each item is a kind of junk the journal filled with (issue #179). */
export const NEVER_SAVED =
  "a question they asked, a fact that was looked up, today's task or anything the assistant said";

/**
 * A message longer than this is pasted material (an email, a log, a document), not the person talking about
 * themselves, so automatic capture leaves it out.
 */
export const SAID_LIMIT = 1000;

/** The most facts one capture keeps. A capture reads a turn or two; the old limit of 8 was once reached by one task. */
export const MAX_FACTS = 5;

/** Words that ask for something to be kept, whatever the rest of the sentence looks like. */
const ASKS_TO_REMEMBER = /\b(remember|don['’]?t forget|keep in mind|from now on|call me)\b/i;

/** "I", "my", "we", "our" as whole words ("I'm" and "we're" included, "Sam's" and "him" not). */
const FIRST_PERSON = /(?<![\p{L}\p{N}'’])(i|im|ive|my|mine|myself|we|our|ours)(?![\p{L}\p{N}])/iu;

/** Words a question or a condition starts with: "how do I…", "can we…", "if I…". */
const QUESTION_START =
  /^(how|what|whats|where|when|why|who|whom|whose|which|can|could|should|would|will|shall|do|does|did|is|are|am|was|were|have|has|may|might|if)\b/i;

/** Words in front of a clause that say nothing about what kind of clause it is. */
const FILLER = /^((so|and|but|ok|okay|hey|well|also|then|now|please)\b[\s,]*)+/i;

function isQuestion(clause: string): boolean {
  const words = clause.trim().replace(FILLER, '').replace(/['’]/g, '');
  return clause.trimEnd().endsWith('?') || QUESTION_START.test(words);
}

/**
 * Whether a message states something about the person who typed it, or asks for something to be remembered. This is
 * the gate in front of automatic capture: a message that fails it is never shown to the extraction model, so a
 * question ("how long do I boil an egg?") or a request ("find a good ramen place") cannot become a memory, whatever
 * the model would have made of it. It only says a message is worth reading; the model still decides what, if
 * anything, to keep. The test is per clause, so "I'm vegetarian, any good recipes?" passes on its first half.
 */
export function statesAboutSelf(text: string): boolean {
  if (ASKS_TO_REMEMBER.test(text)) return true;
  const clauses = text.match(/[^.!?;,\n]+[.!?;,\n]*/g) ?? [];
  return clauses.some((clause) => FIRST_PERSON.test(clause) && !isQuestion(clause));
}

const ONE_OFF =
  /^(the user )?(asked|wanted|requested|needed|wondered|inquired|enquired|(is|was) (asking|looking|wondering|concerned|curious)|interested in (how|why|what|whether))\b/i;

/**
 * Whether a fact only reports what was asked or wanted in the conversation ("Asked about…", "Wanted a reminder…",
 * "Interested in how…"). That is how a model words a question it has turned into a fact, so capture drops it.
 */
export function soundsOneOff(fact: string): boolean {
  return ONE_OFF.test(fact.trim());
}
