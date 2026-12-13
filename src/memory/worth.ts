import { dropSubject } from './similar';

/**
 * What earns a memory. One wording, given to every model that can save one: the memory tool's description, the chat
 * prompt and automatic capture's extraction prompt. Written for a small local model: a short list, no judgement words.
 * The text is fixed, so the system prompt and the tool schemas stay byte-identical across turns.
 */
export const WORTH_SAVING =
  'who they are, a standing preference, a relationship, a routine, a goal or a long-running project';

/** What never earns one, for the chat model, which sees everything. Each item is a kind of junk from issue #179. */
export const NEVER_SAVED =
  "a question they asked, a fact that was looked up, today's task or anything the assistant said";

/** The same, for the extraction model: it is shown only what the person said, so only what a person can say. */
export const NEVER_SAID = "a question they asked or today's task";

/**
 * The most of one message automatic capture reads. A longer message is mostly pasted material (an email, a log, a
 * document), so only its sentences about the person are read, up to this many characters (worthReading).
 */
export const SAID_LIMIT = 1000;

/** The most facts one automatic capture keeps. It reads a turn or two; the old limit of 8 was once reached by one task. */
export const CAPTURE_FACTS = 5;

/** The most facts offered for review at exit (`memory.capture = "ask"`): the owner approves each, over a whole chat. */
export const REVIEW_FACTS = 8;

/** A letter or digit on either side makes it part of another word: "him" is not "I'm", "Sam's" is not "my". */
const NOT_BEFORE = String.raw`(?<![\p{L}\p{N}'’])`;
const NOT_AFTER = String.raw`(?![\p{L}\p{N}])`;

/** "call me Sam", but not "call me when the build finishes" or `call me.update()`. */
const CALL_ME = String.raw`\bcall me\s+(?!(?:when|if|back|once|after|before|later|as)\b)\p{L}`;

/** In chat, any wording that asks for something to be kept; the chat prompt is there for what this lets through. */
const ASKS_TO_REMEMBER = new RegExp(
  String.raw`\b(remember|don['’]?t forget|keep in mind|from now on)\b|${CALL_ME}`,
  'iu',
);

/**
 * Outside chat, only the forms that hand over a fact: "remember that…", "remember I…", "don't forget that…", "keep
 * in mind that…", "from now on…", "call me…". "Remember to update the changelog" is a task, not a memory.
 */
const HANDS_OVER_A_FACT = new RegExp(
  String.raw`\b(remember|don['’]?t forget|keep in mind)[,:]?\s+(that|i|my|we|our)${NOT_AFTER}|\bfrom now on\b|${CALL_ME}`,
  'iu',
);

/** "I", "my", "we", "our" as whole words ("I'm" and "we're" included). */
const FIRST_PERSON = new RegExp(`${NOT_BEFORE}(i|im|ive|my|mine|myself|we|our|ours)${NOT_AFTER}`, 'iu');

/**
 * Words a question or a condition starts with: "how do I…", "what's my…", "can we…", "if I…". Apostrophes stay in
 * the clause, so "we're moving" is never read as "were moving".
 */
const QUESTION_START = new RegExp(
  `^(how['’]?s|how|what['’]?s|what|where['’]?s|where|when|why|who['’]?s|who|whom|whose|which|can|could|should|would|will|shall|do|does|did|is|are|am|was|were|have|has|may|might|if)${NOT_AFTER}`,
  'iu',
);

/** "When I ask for code I want TypeScript": "when" in front of the person opens a statement, not a question. */
const WHEN_SELF = new RegExp(String.raw`^when\s+(i|we|my|our)${NOT_AFTER}`, 'iu');

/** A standing instruction says how to behave from here on, without an "I": "always use British spelling". */
const STANDING = /^(always|never(?! ?mind)|going forward|in future|every time|whenever)\b/i;

/** Words in front of a clause that say nothing about what kind of clause it is. */
const FILLER = /^((so|and|but|ok|okay|hey|well|also|then|now|please)\b[\s,]*)+/i;

/** A statement of what the person is, tucked inside a question: "…since I'm vegetarian?". Not "…if I'm using X?". */
const BEING = new RegExp(String.raw`${NOT_BEFORE}(i['’]?m|i am|we['’]re|we are)\s+(?!\p{L}+ing\b)\p{L}`, 'iu');

/** Someone in the person's life named inside a question: "…for my vegan daughter?", "…my wife is called Anna?". */
const KIN_MENTION = new RegExp(
  String.raw`${NOT_BEFORE}(my|our)\s+(?:[\p{L}\p{N}-]+\s+){0,3}(wife|husband|partner|girlfriend|boyfriend|spouse|son|daughter|kids?|child|children|baby|mum|mom|mother|dad|father|parents?|brother|sister|grandma|grandpa|grandmother|grandfather|uncle|aunt|cousin|niece|nephew|family|friend|flatmate|roommate|boss|dog|cat|pet)${NOT_AFTER}`,
  'iu',
);

/** The message without what it quotes: text in double quotes and `>` lines are someone else's words. */
const unquoted = (text: string) => text.replace(/^\s*>.*$/gm, ' ').replace(/"[^"\n]*"|“[^”\n]*”/g, ' ');

function isQuestion(clause: string): boolean {
  if (clause.trimEnd().endsWith('?')) return true;
  const opening = clause.trim().replace(FILLER, '');
  return !WHEN_SELF.test(opening) && QUESTION_START.test(opening);
}

/** A question passes only on a fact stated inside it; anything else needs the person, or a standing instruction. */
function saysSomething(clause: string): boolean {
  if (isQuestion(clause)) return BEING.test(clause) || KIN_MENTION.test(clause);
  return FIRST_PERSON.test(clause) || STANDING.test(clause.trim().replace(FILLER, ''));
}

/**
 * The gate in front of automatic capture in chat: whether a message states something about the person who typed it,
 * gives a standing instruction, or asks for something to be remembered. A message that fails is never shown to the
 * extraction model, so a plain question ("how long do I boil an egg?") or request ("find a good ramen place") cannot
 * become a memory whatever the model would have made of it. It is deliberately loose the other way: "I need a login
 * page" passes, and the extraction prompt is what keeps it out. The test is per clause, so "I'm vegetarian, any good
 * recipes?" passes on its first half. English only: a message in another language rarely passes, and what it says
 * is then saved by the chat model's memory tool or not at all.
 */
export function statesAboutSelf(text: string): boolean {
  const own = unquoted(text);
  if (ASKS_TO_REMEMBER.test(own)) return true;
  return (own.match(/[^.!?;,\n]+[.!?;,\n]*/g) ?? []).some(saysSomething);
}

/**
 * The gate outside chat (code, work, ask), where nearly every "I", "my" and "we" is about the work ("my code
 * crashes", "we should refactor this"): only a message that explicitly hands over something to remember passes.
 */
export function asksToKeep(text: string): boolean {
  return HANDS_OVER_A_FACT.test(unquoted(text));
}

/**
 * The part of a message automatic capture shows the extraction model, or undefined when there is none. A message up
 * to SAID_LIMIT is shown whole when it passes the gate for its mode. A longer one is not dropped (a long
 * self-introduction is worth reading): it is shown from the sentence that asks to be remembered, and otherwise, in
 * chat, as its sentences that pass the gate, cut at SAID_LIMIT either way.
 */
export function worthReading(text: string, mode: string): string | undefined {
  const chat = mode === 'chat';
  const passes = chat ? statesAboutSelf : asksToKeep;
  if (text.length <= SAID_LIMIT) return passes(text) ? text : undefined;
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());
  const asks = chat ? ASKS_TO_REMEMBER : HANDS_OVER_A_FACT;
  const from = sentences.findIndex((s) => asks.test(unquoted(s)));
  const kept = sentences.filter((s, i) => (from >= 0 && i >= from) || (chat && statesAboutSelf(s)));
  return kept.join(' ').slice(0, SAID_LIMIT).trim() || undefined;
}

/** How a model words a question it has turned into a fact, once the subject is set aside. */
const ONE_OFF =
  /^(asked (about|for|how|what|why|whether|if)|(wanted|wants) to know|wondered|inquired|enquired|(is|was) (asking (about|for|how|what|why|whether|if)|wondering)|requested (a|an|the|help|information)|(is )?interested in (how|why|what|whether)|would like (a|an|the|to know))\b/;

/**
 * Whether a fact only reports what was asked about in the conversation ("Asked about…", "Wants to know…",
 * "Interested in how…", "Would like a…"), so capture drops it. It goes by what was asked for, not the verb alone:
 * "Asked to be called Scott." and "Requested British spelling in all replies." are standing requests and stay.
 * `name` is the owner's name, so "Scott asked about eggs." is caught like "The user asked about eggs.".
 */
export function soundsOneOff(fact: string, name = ''): boolean {
  return ONE_OFF.test(dropSubject(fact.trim().toLowerCase(), name));
}
