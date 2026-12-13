import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  currentSection,
  fieldSections,
  NO_MATCH_TEXT,
  searchWords,
  sectionId,
  sectionInView,
  sectionLinks,
  sectionOpen,
  sectionOptions,
  sectionsToShow,
} from '../web/src/settingspage';
import type { FieldWithValue } from '../web/src/shapes';
import { getCollapsed, loadSidebar, setCollapsed } from '../web/src/sidebar';
import { SettingsPage, SettingsView } from '../web/src/views/Settings';

const field = (section: string, key: string, label: string, help: string, over: Partial<FieldWithValue> = {}) =>
  ({ section, key, label, help, kind: 'text', applies: 'now', value: '', editable: true, ...over }) as FieldWithValue;

const FIELDS: FieldWithValue[] = [
  field('Models', 'models.code', 'Code model', 'The model that edits and runs code.'),
  field('Models', 'models.agent', 'Subagent model', 'The model subagents run on.'),
  field('Agent', 'maxSteps', 'Max steps per turn', 'How many model steps one turn may take.', {
    kind: 'number',
    value: 30,
  }),
  field('Agent', 'think.code', 'Thinking in code mode', 'Let the code model reason before it answers.', {
    kind: 'bool',
    value: true,
  }),
  field('Agent', 'grounding', 'Web grounding for ask and chat', 'Whether answers are checked against a web search.', {
    kind: 'choice',
    choices: ['off', 'auto', 'always'],
    value: 'auto',
  }),
  field('Voice', 'voice.speak', 'Speak replies', 'Read each reply aloud.', { kind: 'bool', value: false }),
];

/** The page's sections as the tests search them: the config sections, then one that holds no settings. */
const SECTIONS = [...fieldSections(FIELDS), { title: 'Passkeys', items: [] }];

const titles = (sections: { title: string }[]) => sections.map((s) => s.title);
const keys = (sections: { items: { key: string }[] }[]) => sections.flatMap((s) => s.items.map((i) => i.key));

const memory = (values: Record<string, string> = {}) => ({
  values,
  getItem: (key: string) => values[key] ?? null,
  setItem: (key: string, value: string) => {
    values[key] = value;
  },
});

afterEach(() => {
  vi.unstubAllGlobals();
  loadSidebar(undefined);
});

describe('the settings sections', () => {
  it('groups the fields under their sections, in the order config.fields sends them', () => {
    const sections = fieldSections(FIELDS);
    expect(titles(sections)).toEqual(['Models', 'Agent', 'Voice']);
    expect(sections[1].items.map((f) => f.key)).toEqual(['maxSteps', 'think.code', 'grounding']);
  });

  it('gives each section an id made from its name, which the sidebar and the selector jump to', () => {
    expect(sectionId('Models')).toBe('settings-models');
    expect(sectionId('Local server')).toBe('settings-local-server');
    expect(sectionId('Signed-in devices')).toBe('settings-signed-in-devices');
  });

  it('lists every section for the sidebar, and the same list as options for the phone selector', () => {
    expect(sectionLinks(SECTIONS)).toEqual([
      { id: 'settings-models', title: 'Models' },
      { id: 'settings-agent', title: 'Agent' },
      { id: 'settings-voice', title: 'Voice' },
      { id: 'settings-passkeys', title: 'Passkeys' },
    ]);
    expect(sectionOptions(SECTIONS)).toEqual([
      { value: 'settings-models', label: 'Models' },
      { value: 'settings-agent', label: 'Agent' },
      { value: 'settings-voice', label: 'Voice' },
      { value: 'settings-passkeys', label: 'Passkeys' },
    ]);
  });
});

describe('searching the settings', () => {
  it('splits a search into lower-case words, and an empty or blank one is no search', () => {
    expect(searchWords('  Code   MODEL ')).toEqual(['code', 'model']);
    expect(searchWords('')).toEqual([]);
    expect(searchWords('   ')).toEqual([]);
  });

  it('leaves every section and setting when nothing is typed', () => {
    expect(sectionsToShow(SECTIONS, '')).toEqual(SECTIONS);
    expect(sectionsToShow(SECTIONS, '  ')).toEqual(SECTIONS);
  });

  it('matches a setting by its name, whatever the case', () => {
    const shown = sectionsToShow(SECTIONS, 'max STEPS');
    expect(titles(shown)).toEqual(['Agent']);
    expect(keys(shown)).toEqual(['maxSteps']);
  });

  it('matches a setting by its config key', () => {
    expect(keys(sectionsToShow(SECTIONS, 'think.code'))).toEqual(['think.code']);
    expect(keys(sectionsToShow(SECTIONS, 'voice.'))).toEqual(['voice.speak']);
  });

  it('matches a setting by its description', () => {
    expect(keys(sectionsToShow(SECTIONS, 'aloud'))).toEqual(['voice.speak']);
    expect(keys(sectionsToShow(SECTIONS, 'web search'))).toEqual(['grounding']);
  });

  it('needs every word, each anywhere in the name, key or description', () => {
    expect(keys(sectionsToShow(SECTIONS, 'model code'))).toEqual(['models.code', 'think.code']);
    expect(keys(sectionsToShow(SECTIONS, 'model aloud'))).toEqual([]);
  });

  it("matches a section's name, which keeps all of its settings", () => {
    const shown = sectionsToShow(SECTIONS, 'voice');
    expect(titles(shown)).toEqual(['Voice']);
    expect(keys(sectionsToShow(SECTIONS, 'agent'))).toEqual(['models.agent', 'maxSteps', 'think.code', 'grounding']);
  });

  it('hides a section with no match, and one that holds no settings unless its name matches', () => {
    expect(titles(sectionsToShow(SECTIONS, 'model'))).toEqual(['Models', 'Agent']);
    expect(titles(sectionsToShow(SECTIONS, 'passkey'))).toEqual(['Passkeys']);
    expect(sectionsToShow(SECTIONS, 'no such setting')).toEqual([]);
  });

  it('lists only the sections that remain in the sidebar and the selector', () => {
    const shown = sectionsToShow(SECTIONS, 'model');
    expect(sectionLinks(shown).map((l) => l.title)).toEqual(['Models', 'Agent']);
    expect(sectionOptions(shown).map((o) => o.label)).toEqual(['Models', 'Agent']);
  });

  it('says what to do when nothing matches', () => {
    expect(NO_MATCH_TEXT).toBe('No settings match. Clear the search.');
  });
});

describe('a folded section', () => {
  it('is open unless it was folded, and a search opens it while it is active', () => {
    expect(sectionOpen({ collapsed: false, searching: false, foldedInSearch: false })).toBe(true);
    expect(sectionOpen({ collapsed: true, searching: false, foldedInSearch: false })).toBe(false);
    expect(sectionOpen({ collapsed: true, searching: true, foldedInSearch: false })).toBe(true);
  });

  it('can be folded during a search, which lasts for that search and is not what is remembered', () => {
    expect(sectionOpen({ collapsed: false, searching: true, foldedInSearch: true })).toBe(false);
    expect(sectionOpen({ collapsed: false, searching: false, foldedInSearch: true })).toBe(true);
  });

  it('is remembered in this browser, each section on its own', () => {
    const storage = memory();
    vi.stubGlobal('localStorage', storage);
    setCollapsed('settings.agent', true);
    expect(storage.values).toEqual({ 'quail.settings.agent.collapsed': 'true' });
    expect(getCollapsed('settings.agent')).toBe(true);
    expect(getCollapsed('settings.models')).toBe(false);
    loadSidebar(memory({ 'quail.settings.voice.collapsed': 'true' }));
    expect(getCollapsed('settings.voice')).toBe(true);
    expect(getCollapsed('settings.agent')).toBe(false);
    expect(getCollapsed('sidebar')).toBe(false);
  });
});

describe('the section in view', () => {
  const tops = (...values: number[]) => values.map((top, i) => ({ id: `s${i}`, top }));

  it('is the last section whose heading has reached the reading line', () => {
    expect(sectionInView(tops(-400, -20, 300), 80)).toBe('s1');
    expect(sectionInView(tops(-400, 80, 300), 80)).toBe('s1');
    expect(sectionInView(tops(-900, -500, 10), 80)).toBe('s2');
  });

  it('is the first section before any heading reaches the line, and none when there are no sections', () => {
    expect(sectionInView(tops(120, 500, 900), 80)).toBe('s0');
    expect(sectionInView([], 80)).toBeUndefined();
  });

  it('stays on a section the owner jumped to while the page has not scrolled since, even at the end of the page', () => {
    const ids = ['s0', 's1', 's2'];
    // The last section is too short to reach the line: the page stops scrolling with s1 on it.
    const picked = { id: 's2', scrollTop: 900 };
    expect(currentSection({ ids, inView: 's1', picked, scrollTop: 900 })).toBe('s2');
    expect(currentSection({ ids, inView: 's1', picked, scrollTop: 880 })).toBe('s1');
    expect(currentSection({ ids, inView: 's1', scrollTop: 900 })).toBe('s1');
  });

  it('forgets a jump to a section the search has since hidden', () => {
    const picked = { id: 's2', scrollTop: 0 };
    expect(currentSection({ ids: ['s0', 's1'], inView: 's0', picked, scrollTop: 0 })).toBe('s0');
  });
});

describe('the settings page', () => {
  const view = (props: Partial<Parameters<typeof SettingsView>[0]> = {}) =>
    renderToStaticMarkup(createElement(SettingsView, { fields: FIELDS, onSet: async () => undefined, ...props }));
  /** The opening tag of the element with this id. */
  const tag = (out: string, id: string) => out.match(new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? '';
  /** The fold button in a section's heading. */
  const fold = (out: string, id: string) =>
    out.match(new RegExp(`<button\\b[^>]*aria-controls="${id}-body"[^>]*>`))?.[0] ?? '';
  const isHidden = (openingTag: string) => /\shidden=""/.test(openingTag);

  it('has a sidebar on a wide window: a button for each section, the one in view marked', () => {
    const out = view({ layout: 'wide' });
    const nav = out.match(/<nav\b[^>]*aria-label="Settings sections"[^>]*>(.*?)<\/nav>/s)?.[1] ?? '';
    expect([...nav.matchAll(/<button\b[^>]*>(.*?)<\/button>/g)].map((m) => m[1])).toEqual(['Models', 'Agent', 'Voice']);
    expect(nav.match(/<button\b[^>]*aria-current="location"[^>]*>(.*?)<\/button>/)?.[1]).toBe('Models');
    expect(nav.match(/aria-current=/g)).toHaveLength(1);
    expect(out).toContain('class="settings settings-wide"');
  });

  it('has a section selector above the form on a phone, in place of the sidebar', () => {
    const out = view({ layout: 'narrow' });
    expect(out).not.toMatch(/<nav\b/);
    expect(out).toMatch(/<label\b[^>]*>(<span[^>]*>)?Section</);
    expect(out).toContain('class="settings settings-narrow"');
  });

  it('has a search box with a label, in both layouts', () => {
    for (const layout of ['wide', 'narrow'] as const) {
      const out = view({ layout });
      expect(out, layout).toMatch(/<label\b[^>]*for="[^"]+"[^>]*>(<span[^>]*>)?Search settings</);
      expect(out, layout).toMatch(/<input\b[^>]*type="search"/);
    }
  });

  it("makes each section's heading a button that says it is open and names what it folds", () => {
    const out = view();
    for (const id of ['settings-models', 'settings-agent', 'settings-voice']) {
      expect(tag(out, id), id).toMatch(/^<section\b/);
      expect(fold(out, id), id).toContain('aria-expanded="true"');
      expect(isHidden(tag(out, `${id}-body`)), id).toBe(false);
    }
    expect(out).toMatch(/<h2\b[^>]*><button\b[^>]*aria-controls="settings-agent-body"[^>]*>Agent/);
  });

  it('shows a folded section as its heading alone, and says so', () => {
    loadSidebar(memory({ 'quail.settings.agent.collapsed': 'true' }));
    const out = view();
    expect(fold(out, 'settings-agent')).toContain('aria-expanded="false"');
    expect(isHidden(tag(out, 'settings-agent-body'))).toBe(true);
    expect(isHidden(tag(out, 'settings-agent'))).toBe(false);
    expect(fold(out, 'settings-models')).toContain('aria-expanded="true"');
  });

  it('hides the settings and sections a search does not match, and lists the rest in the sidebar', () => {
    const out = view({ layout: 'wide', startQuery: 'think' });
    expect(isHidden(tag(out, 'settings-agent'))).toBe(false);
    expect(isHidden(tag(out, 'settings-models'))).toBe(true);
    expect(isHidden(tag(out, 'settings-voice'))).toBe(true);
    const rows = [...out.matchAll(/<div\b[^>]*class="field-row field-block"[^>]*>/g)].map((m) => m[0]);
    expect(rows).toHaveLength(FIELDS.length);
    // Only Thinking in code mode is left showing; the others keep their place, and their unsaved state, out of sight.
    expect(rows.filter((row) => !isHidden(row))).toHaveLength(1);
    const nav = out.match(/<nav\b[^>]*>(.*?)<\/nav>/s)?.[1] ?? '';
    expect([...nav.matchAll(/<button\b[^>]*>(.*?)<\/button>/g)].map((m) => m[1])).toEqual(['Agent']);
    expect(out).not.toContain(NO_MATCH_TEXT);
  });

  it('opens a folded section while a search matches inside it', () => {
    loadSidebar(memory({ 'quail.settings.agent.collapsed': 'true' }));
    const out = view({ startQuery: 'max steps' });
    expect(fold(out, 'settings-agent')).toContain('aria-expanded="true"');
    expect(isHidden(tag(out, 'settings-agent-body'))).toBe(false);
  });

  it('says what to do when the search matches nothing, with a button that clears it', () => {
    const out = view({ startQuery: 'no such setting' });
    expect(out).toContain(NO_MATCH_TEXT);
    expect(out).toMatch(/<button\b[^>]*>.*?Clear search.*?<\/button>/s);
    expect(view()).not.toContain(NO_MATCH_TEXT);
  });

  it('draws a switch at the small size', () => {
    const out = view();
    const tracks = [...out.matchAll(/<div\b[^>]*class="astryx-switch [^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(tracks).toHaveLength(2);
    for (const track of tracks) expect(track).toContain('data-size="sm"');
  });

  it("marks a setting's dropdown, so it is as wide as its choices need and not the whole row", () => {
    const out = view({ layout: 'narrow' });
    const selectors = [...out.matchAll(/<div\b[^>]*class="astryx-selector [^"]*"[^>]*>/g)].map((m) => m[0]);
    // The section selector, then the one choice field.
    expect(selectors).toHaveLength(2);
    expect(selectors[0]).not.toContain('field-select');
    expect(selectors[1]).toMatch(/class="[^"]* field-select"/);
  });

  it('marks a number field, which holds a few digits and is drawn as narrow as a dropdown', () => {
    const numbers = [...view().matchAll(/<div\b[^>]*class="astryx-number-input [^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(numbers).toHaveLength(1);
    expect(numbers[0]).toMatch(/class="[^"]* field-number"/);
  });

  it('searches the theme and the sections that are not settings by name, on the whole page', () => {
    const never = (() => new Promise(() => {})) as never;
    const page = (startQuery: string) =>
      renderToStaticMarkup(createElement(SettingsPage, { request: never, startQuery }));
    const all = page('');
    for (const id of ['settings-appearance', 'settings-passkeys', 'settings-signed-in-devices']) {
      expect(isHidden(tag(all, id)), id).toBe(false);
    }
    const theme = page('theme');
    expect(isHidden(tag(theme, 'settings-appearance'))).toBe(false);
    expect(isHidden(tag(theme, 'settings-passkeys'))).toBe(true);
    const passkeys = page('passkeys');
    expect(isHidden(tag(passkeys, 'settings-passkeys'))).toBe(false);
    expect(isHidden(tag(passkeys, 'settings-appearance'))).toBe(true);
  });
});
