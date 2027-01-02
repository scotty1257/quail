/**
 * The settings page's own logic, kept out of React so tests can call it: which settings a search leaves, which
 * sections remain for the sidebar and the phone's selector, whether a section is open, and which section the reader
 * is in.
 */
import type { ModelChoice } from '../../src/interaction/models';
import { folded } from '../../src/store/match';
import { modelName } from './modelname';
import { getCollapsed, type SettingsPart, setCollapsed } from './sidebar';

/**
 * What a search reads of one setting: its name, its config key ('' for one kept in this browser) and its
 * description. `editable: false` is a setting only the machine may change, which the page badges with READ_ONLY_TEXT.
 */
export interface Searchable {
  label: string;
  key: string;
  help: string;
  /** Other words a search finds it by: what its choices are called. */
  keywords?: string;
  editable?: boolean;
}

/**
 * A section of the settings page: its heading and the settings under it. A section that is not settings (the
 * passkeys, the engine) has none. A search finds a section by its name or by `keywords`: the words for what it is for,
 * which are on its buttons and in its text ('enroll', 'sign out', 'config.toml').
 */
export interface SettingsSection<T extends Searchable = Searchable> {
  title: string;
  items: T[];
  keywords?: string;
}

/** The line in place of the sections when a search matches nothing; the Clear search button stands beside it. */
export const NO_MATCH_TEXT = 'No settings match.';

/** The badge on a setting only config.toml on the machine may change. A search reads it with the setting. */
export const READ_ONLY_TEXT = 'Set in config.toml on the machine';

/** The config fields grouped under their sections, sections and fields both in the order config.fields sends them. */
export function fieldSections<T extends Searchable & { section: string }>(fields: T[]): SettingsSection<T>[] {
  const titles = [...new Set(fields.map((f) => f.section))];
  return titles.map((title) => ({ title, items: fields.filter((f) => f.section === title) }));
}

/** A search as its words, folded (src/store/match.ts). No words means no search is active. */
export function searchWords(query: string): string[] {
  return folded(query).split(/\s+/).filter(Boolean);
}

/** Whether every word is somewhere in `text`, whatever its case and however its accents are stored. */
const hasWords = (text: string, words: string[]): boolean => {
  const haystack = folded(text);
  return words.every((word) => haystack.includes(word));
};

/** Everything a search reads of a setting: its section's name, its own name, key and description, and its badge. */
const settingText = (section: string, item: Searchable): string =>
  [section, item.label, item.key, item.help, item.keywords ?? '', item.editable === false ? READ_ONLY_TEXT : ''].join(
    ' ',
  );

const NONE: ReadonlySet<string> = new Set();

/**
 * The sections a search leaves, each with the settings that match: every word of the search must be in the setting's
 * name, key, description or badge, or in its section's name (so a section's name keeps all of it). A section with no
 * match is left out, unless its name or its keywords match: it is then shown whole. An empty search leaves everything.
 *
 * `held` are the keys of settings that stay whatever the search: a row showing an error, or a value not saved yet,
 * must not go out of sight because the owner started typing in the search box.
 */
export function sectionsToShow<T extends Searchable>(
  sections: SettingsSection<T>[],
  query: string,
  held: ReadonlySet<string> = NONE,
): SettingsSection<T>[] {
  const words = searchWords(query);
  if (words.length === 0) return sections;
  return sections.flatMap((section) => {
    const matches = (i: T) => hasWords(settingText(section.title, i), words);
    const isNamed = hasWords(`${section.title} ${section.keywords ?? ''}`, words);
    if (isNamed && !section.items.some(matches)) return [section];
    const items = section.items.filter((i) => matches(i) || held.has(i.key));
    return items.length > 0 ? [{ ...section, items }] : [];
  });
}

/**
 * Whether a setting holds a model (models.code, models.agent, …): the page shows it as a button that opens the
 * Model picker, so only a model the engine lists can be saved, never a typo.
 */
export function isModelField(field: { key: string; kind: string }): boolean {
  return field.kind === 'text' && field.key.startsWith('models.');
}

/**
 * Whether a model setting may be emptied. Only the subagent model and the assistant's may (the server refuses an empty
 * one elsewhere, src/config/fields.ts): empty, subagents run on the conversation's own model, and the assistant on the
 * chat model.
 */
export function clearsModel(key: string): boolean {
  return key === 'models.agent' || key === 'models.assistant';
}

/**
 * Whether saving a setting changes the model list or a mode's default model, so a page showing models reads the
 * list again: a model setting, a provider's, or the local server's (its models folder, its port, whether it starts).
 * Any other setting leaves the list as it was, and reading it again would cost a catalogue request for nothing.
 */
export function changesModelList(key: string): boolean {
  return /^(models|providers|local)\./.test(key);
}

/** What an empty subagent model's button says: subagents run on the conversation's own model. */
export const SESSION_MODEL_TEXT = "The conversation's model";

/** What an empty assistant model's button says: that work is in no conversation of the owner's. */
export const CHAT_MODEL_TEXT = 'The chat model';

/**
 * What a model setting's button shows: the model's readable name, then its lab and where it runs once the list holds
 * it. An unknown lab is left out, and an empty setting (at `key`) is the conversation's model, or the chat model.
 */
export function modelButtonFacts(
  models: readonly ModelChoice[] | undefined,
  id: string,
  key?: string,
): { name: string; lab?: string; where?: 'Local' | 'Remote' } {
  if (id === '') return { name: key === 'models.assistant' ? CHAT_MODEL_TEXT : SESSION_MODEL_TEXT };
  const listed = models?.find((m) => m.id === id);
  return {
    name: modelName(id, models),
    ...(listed && listed.lab !== 'unknown' ? { lab: listed.lab } : {}),
    ...(listed ? { where: listed.location === 'local' ? 'Local' : 'Remote' } : {}),
  };
}

/** Words in a text setting's name that say its value is long: somewhere on disk, an address, a command line. */
const LONG_VALUE_NAME = /\b(url|path|folder|directory|file|address|command)\b/i;
/** The same, as the last word of a config key: `web.searxngUrl`, `local.binaryPath`. */
const LONG_VALUE_KEY = /(Url|Path|Folder|Dir|File|Command)$/;

/**
 * How wide a text setting's field is. config.fields says only that the value is text, so the name and the key
 * decide: a path, an address or a command takes the whole row, and everything else (a name, a colour) a middle
 * width that fits it without stretching across the page.
 */
export function textFieldWidth(field: { key: string; label: string }): 'middle' | 'full' {
  return LONG_VALUE_NAME.test(field.label) || LONG_VALUE_KEY.test(field.key) ? 'full' : 'middle';
}

/** A section's name as a slug: 'Local server' is 'local-server'. */
const slug = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** The app's section with its version and its engine's log: what Show log opens (StartQuail). */
export const ENGINE_SECTION = 'Engine';

/** The id of a section's element, made from its name: what the sidebar and the phone's selector scroll to. */
export function sectionId(title: string): string {
  return `settings-${slug(title)}`;
}

/** The name a section's fold is remembered under (web/src/sidebar.ts). */
export function sectionPart(title: string): SettingsPart {
  return `settings.${slug(title)}`;
}

/**
 * Opens a section the owner jumps to from the section list, and remembers it open: a jump that lands on a folded
 * heading shows nothing of what was asked for. An open section is left alone, so nothing is written.
 */
export function unfoldSection(title: string): void {
  const part = sectionPart(title);
  if (getCollapsed(part)) setCollapsed(part, false);
}

/** The sidebar's list: each section's name with the id to jump to. */
export function sectionLinks(sections: SettingsSection[]): { id: string; title: string }[] {
  return sections.map((s) => ({ id: sectionId(s.title), title: s.title }));
}

/** The phone selector's options: the sidebar's list, as a selector takes it. */
export function sectionOptions(sections: SettingsSection[]): { value: string; label: string }[] {
  return sectionLinks(sections).map((l) => ({ value: l.id, label: l.title }));
}

/**
 * Whether a section shows its settings. Outside a search that is what this browser remembers. A search opens every
 * section it leaves, so a match is never hidden in a folded one; folding one then lasts for that search only.
 */
export function sectionOpen(o: { collapsed: boolean; searching: boolean; foldedInSearch: boolean }): boolean {
  return o.searching ? !o.foldedInSearch : !o.collapsed;
}

/**
 * How far below the top of the scrolling area the reading line is: a section whose heading has come up to it is the
 * one being read. Mid-page it is a quarter of the way down. At the top of the page it is the top itself, and comes
 * down only as the page scrolls, so the first section is marked on arrival however short it is (Appearance is one
 * setting, so Models' heading started out above the quarter and took the mark). Near the end it moves on down to the
 * bottom as the page runs out, so the last sections, which can never scroll up to the quarter, are marked as they come
 * into view. A page too short for both runs from the top to the bottom as it scrolls.
 */
export function readingLine(o: { scrollTop: number; clientHeight: number; scrollHeight: number }): number {
  const scrollable = o.scrollHeight - o.clientHeight;
  if (scrollable <= 0) return 0;
  if (scrollable < o.clientHeight) return (o.clientHeight * o.scrollTop) / scrollable;
  const left = scrollable - o.scrollTop;
  return Math.max(Math.min(o.scrollTop, o.clientHeight / 4), o.clientHeight - left);
}

/**
 * The section the reader is in: the last one whose top has reached `line` (readingLine below the top of the
 * scrolling area), or the first while none has. `tops` are in page order, in the same coordinates as `line`.
 */
export function sectionInView(tops: { id: string; top: number }[], line: number): string | undefined {
  let current = tops[0]?.id;
  for (const section of tops) if (section.top <= line) current = section.id;
  return current;
}

/** A section the owner jumped to, and where the page had scrolled to when the jump finished. */
export interface PickedSection {
  id: string;
  scrollTop: number;
}

/**
 * The section to mark as current. A section near the end of the page cannot scroll up to the reading line, so after
 * a jump the mark stays on the section that was asked for until the page scrolls again; then it follows the page.
 * A jump to a section the search has since hidden is forgotten.
 */
export function currentSection(o: {
  ids: string[];
  inView?: string;
  picked?: PickedSection;
  scrollTop: number;
}): string | undefined {
  const pickHolds = o.picked !== undefined && o.picked.scrollTop === o.scrollTop && o.ids.includes(o.picked.id);
  return pickHolds ? o.picked?.id : o.inView;
}
