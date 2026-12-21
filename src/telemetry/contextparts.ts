/**
 * The parsers behind /context (./contextbreakdown) that split the system prompt and quail's added context into named
 * parts. They only read the prompt, so the frozen prefix stays as it is.
 */

/** A named slice of the system prompt; the texts of all parts join back to the whole prompt. */
export interface PromptPart {
  name: string;
  text: string;
}

/** The longest part name shown, so a heading such as the repo map's long one keeps a table row short. */
const PART_NAME_MAX = 40;

const shortName = (heading: string) =>
  heading.length > PART_NAME_MAX ? `${heading.slice(0, PART_NAME_MAX - 1).trimEnd()}…` : heading;

/**
 * The system prompt cut at each `## ` heading line (the sections src/modes/index.ts joins), outside code fences. The
 * text before the first heading is "Instructions"; it is left out when it is blank.
 */
export function systemPromptParts(system: string): PromptPart[] {
  const parts: PromptPart[] = [{ name: 'Instructions', text: '' }];
  let fenced = false;
  for (const line of system.split(/(?<=\n)/)) {
    if (line.startsWith('```')) fenced = !fenced;
    if (!fenced && line.startsWith('## ')) parts.push({ name: shortName(line.slice(3).trim()), text: '' });
    parts[parts.length - 1].text += line;
  }
  return parts[0].text.trim() ? parts : parts.slice(1);
}

/** A block quail added to a user message, such as `<context>` or `<git_status>`, by its tag name. */
export interface AddedBlock {
  tag: string;
  text: string;
}

/**
 * A tag opening a line and then ending its own, closed on a line of its own: the shape of every block quail adds
 * (context, project_files, git_status, web_results, reminder, attached_files, api_reference, user_shell…). Inline
 * markup a person typed, such as `<b>bold</b>`, does not have it.
 */
const ADDED_BLOCK = /^<([a-z_]+)(?:\s[^>\n]*)?>\n[\s\S]*?\n?<\/\1>/gm;

/**
 * The tagged blocks in a user message, in order. The compaction summary is left out: /context counts it as the
 * earlier conversation, not as added context.
 */
export function addedContextBlocks(content: string): AddedBlock[] {
  return [...content.matchAll(ADDED_BLOCK)]
    .filter((m) => m[1] !== 'conversation_summary')
    .map((m) => ({ tag: m[1], text: m[0] }));
}
