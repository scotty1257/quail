import { VOICE_LIMITS } from '../../../src/desktop/protocol/version';

/**
 * The browser's copy of the engine's speechChunks rules (src/voice/tts.ts): an answer's Markdown as plain sentences
 * to speak, each at most VOICE_LIMITS.speechChars characters so one voice.synthesize request takes it. It is a copy
 * because the client bundles only the dependency-free parts of src/ (test/web-build.test.ts), and both follow the
 * same rules: code blocks, images, tables' rules and markup go; a link becomes its words; a heading or list item is a
 * sentence of its own; a long sentence is cut at commas, then at spaces; a long first sentence is cut after its first
 * clause, so the first audio comes sooner; and about 2000 characters are read, the rest left on screen.
 */
export function speechChunks(markdown: string, max: number = VOICE_LIMITS.speechChars): string[] {
  const chunks = capped(speakableLines(markdown).flatMap(sentences)).flatMap((sentence) => fitWithin(sentence, max));
  return [...firstClause(chunks[0] ?? ''), ...chunks.slice(1)].filter(Boolean);
}

/** As the engine's speakable: about this much of an answer is read aloud, and the rest left on screen. */
const SPOKEN_CHARS = 2000;

/** The sentences up to SPOKEN_CHARS, and a note that the rest is on screen when there is more. */
function capped(list: string[]): string[] {
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    total += list[i].length + 1;
    if (total > SPOKEN_CHARS && i > 0) return [...list.slice(0, i), 'The rest is on screen.'];
  }
  return list;
}

/** A first chunk longer than this is split at its first clause, as the engine does. */
const FIRST_CHUNK = 60;

/**
 * The first chunk, split after its first comma, semicolon or colon when it is long: nothing plays until the first
 * chunk is made (about half real time), so a short one brings the first audio forward. A clause of fewer than 20
 * characters ("Yes, ...") stays with what follows. The engine's speechChunks has the same rule.
 */
function firstClause(chunk: string): string[] {
  if (chunk.length <= FIRST_CHUNK) return [chunk];
  const m = /^(.{20,}?[,;:])\s+(\S.*)$/s.exec(chunk);
  return m ? [m[1], m[2]] : [chunk];
}

/** The Markdown as plain text, one block (a paragraph, heading, list item or table row) per entry. */
export function speakableLines(markdown: string): string[] {
  const blocks: string[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length) blocks.push(paragraph.join(' '));
    paragraph = [];
  };
  for (const raw of withoutCode(markdown).split('\n')) {
    const line = raw.trim();
    if (line === '' || /^([-*_])(\s*\1){2,}$/.test(line) || /^\|?[\s:|-]+\|[\s:|-]*$/.test(line)) {
      endParagraph();
      continue;
    }
    const block = /^(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/.exec(line);
    const table = line.startsWith('|');
    if (block || table) {
      endParagraph();
      const text = table ? tableRow(line) : line.slice(block?.[0].length ?? 0);
      const spoken = inline(text);
      if (spoken) blocks.push(block?.[0].startsWith('>') ? spoken : endSentence(spoken));
      continue;
    }
    const spoken = inline(line);
    if (spoken) paragraph.push(spoken);
  }
  endParagraph();
  return blocks.filter((b) => b !== '');
}

/** Drops fenced code blocks (``` and ~~~), an unclosed one to the end: code read aloud is noise. */
function withoutCode(markdown: string): string {
  return markdown.replace(/^\s*(```|~~~)[^\n]*\n[\s\S]*?(^\s*\1[^\n]*$|(?![\s\S]))/gm, '\n');
}

/** A table row's cells, as a list. */
function tableRow(line: string): string {
  return line
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim())
    .filter(Boolean)
    .join(', ');
}

/** One line's inline Markdown as plain words. */
function inline(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<(https?:\/\/[^>]+)>/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])[*_](?=\S)(.+?)(?<=\S)[*_](?![\w*])/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A heading or list item ends as a sentence, so the voice pauses after it. */
function endSentence(text: string): string {
  return /[.!?:;…]["')\]]*$/.test(text) ? text : `${text}.`;
}

/** A block cut after each sentence's closing mark (and any quote or bracket that closes with it). */
function sentences(block: string): string[] {
  return block
    .split(/(?<=[.!?…]["')\]]*)\s+(?=\S)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A sentence in pieces of at most `max` characters: at commas (and ; :) where it can, then at spaces, then anywhere. */
function fitWithin(sentence: string, max: number): string[] {
  if (sentence.length <= max) return [sentence];
  const byComma = pack(sentence.split(/(?<=[,;:])\s+/), max);
  return byComma.flatMap((piece) =>
    piece.length <= max ? [piece] : pack(piece.split(/\s+/), max).flatMap((p) => hardCut(p, max)),
  );
}

/** Joins parts with spaces into as few pieces as fit `max`; a part longer than `max` stays a piece of its own. */
function pack(parts: string[], max: number): string[] {
  const out: string[] = [];
  let current = '';
  for (const part of parts) {
    const joined = current ? `${current} ${part}` : part;
    if (joined.length <= max || !current) current = joined;
    else {
      out.push(current);
      current = part;
    }
  }
  if (current) out.push(current);
  return out;
}

function hardCut(text: string, max: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += max) out.push(text.slice(i, i + max));
  return out;
}
