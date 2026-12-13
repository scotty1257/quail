/**
 * The settings page's own logic, kept out of React so tests can call it: which settings a search leaves, which
 * sections remain for the sidebar and the phone's selector, whether a section is open, and which section the reader
 * is in.
 */
import type { SettingsPart } from './sidebar';

/** What a search reads of one setting: its name, its config key ('' for one kept in this browser) and its description. */
export interface Searchable {
  label: string;
  key: string;
  help: string;
}

/**
 * A section of the settings page: its heading and the settings under it. A section that is not settings (the
 * passkeys, the engine) has none, and a search finds it by its name alone.
 */
export interface SettingsSection<T extends Searchable = Searchable> {
  title: string;
  items: T[];
}

/** The line in place of the sections when a search matches nothing. */
export const NO_MATCH_TEXT = 'No settings match. Clear the search.';

/** The config fields grouped under their sections, sections and fields both in the order config.fields sends them. */
export function fieldSections<T extends Searchable & { section: string }>(fields: T[]): SettingsSection<T>[] {
  const titles = [...new Set(fields.map((f) => f.section))];
  return titles.map((title) => ({ title, items: fields.filter((f) => f.section === title) }));
}

/** A search as its words, in lower case. No words means no search is active. */
export function searchWords(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Whether every word is somewhere in `text`, whatever its case. */
const hasWords = (text: string, words: string[]): boolean => {
  const haystack = text.toLowerCase();
  return words.every((word) => haystack.includes(word));
};

/**
 * The sections a search leaves, each with the settings that match: every word of the search must be in the setting's
 * name, key or description, or in its section's name (so a section's name keeps all of it). A section with no match
 * is left out. An empty search leaves everything, the sections that hold no settings included.
 */
export function sectionsToShow<T extends Searchable>(
  sections: SettingsSection<T>[],
  query: string,
): SettingsSection<T>[] {
  const words = searchWords(query);
  if (words.length === 0) return sections;
  return sections
    .map((section) => ({
      title: section.title,
      items: section.items.filter((i) => hasWords(`${section.title} ${i.label} ${i.key} ${i.help}`, words)),
    }))
    .filter((section) => section.items.length > 0 || hasWords(section.title, words));
}

/** A section's name as a slug: 'Local server' is 'local-server'. */
const slug = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** The id of a section's element, made from its name: what the sidebar and the phone's selector scroll to. */
export function sectionId(title: string): string {
  return `settings-${slug(title)}`;
}

/** The name a section's fold is remembered under (web/src/sidebar.ts). */
export function sectionPart(title: string): SettingsPart {
  return `settings.${slug(title)}`;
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
 * The section the reader is in: the last one whose top has reached `line` (a little below the top of the scrolling
 * area), or the first while none has. `tops` are in page order, in the same coordinates as `line`.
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
