import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_FIELDS, parseFieldInput } from '../src/config/fields';
import type { FieldWithValue } from '../src/engine/protocol/results';
import type { ModelChoice } from '../src/interaction/models';
import {
  CHAT_MODEL_TEXT,
  changesModelList,
  clearsModel,
  currentSection,
  fieldSections,
  isModelField,
  modelButtonFacts,
  NO_MATCH_TEXT,
  READ_ONLY_TEXT,
  readingLine,
  SESSION_MODEL_TEXT,
  searchWords,
  sectionId,
  sectionInView,
  sectionLinks,
  sectionOpen,
  sectionOptions,
  sectionsToShow,
  textFieldWidth,
  unfoldSection,
} from '../web/src/settingspage';
import { getCollapsed, loadSidebar, setCollapsed } from '../web/src/sidebar';
import {
  enginePinnedOpen,
  fieldHolds,
  fieldPageSections,
  joinSections,
  type PageSection,
  SettingsPage,
  SettingsSections,
  SettingsView,
} from '../web/src/views/Settings';

/** What each model setting hands its picker: a static render cannot press, so the test calls what a press would. */
const pickers = vi.hoisted(() => [] as { anchorRef?: unknown; onOpen?: () => void; onClose?: () => void }[]);

vi.mock('../web/src/views/ModelPicker', async (original) => ({
  ...(await original<typeof import('../web/src/views/ModelPicker')>()),
  ModelPicker: (props: (typeof pickers)[number]) => {
    pickers.push(props);
    return null;
  },
}));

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
const SECTIONS = [...fieldSections(FIELDS), { title: 'Passkeys', items: [], keywords: 'enroll add remove device' }];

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

  it('matches an accented word whichever way it is stored or typed', () => {
    const [one, two] = ['NFC', 'NFD'].map((form) => 'Café'.normalize(form));
    const sections = (label: string) => [{ title: 'Places', items: [field('Places', 'x', label, '')] }];
    expect(sectionsToShow(sections(one), two)).toEqual(sections(one));
    expect(sectionsToShow(sections(two), one)).toEqual(sections(two));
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

  it('says so when nothing matches; the button beside the line is what clears the search', () => {
    expect(NO_MATCH_TEXT).toBe('No settings match.');
  });

  it('finds a section that holds no settings by what it is for, not only by its name', () => {
    expect(titles(sectionsToShow(SECTIONS, 'enroll'))).toEqual(['Passkeys']);
    expect(titles(sectionsToShow(SECTIONS, 'remove DEVICE'))).toEqual(['Passkeys']);
    // The words belong to the section: they do not pull in another section's settings.
    expect(keys(sectionsToShow(SECTIONS, 'enroll'))).toEqual([]);
  });

  it('shows a section whole when only what it is for matches, and its matching settings when some do', () => {
    const agent = { ...fieldSections(FIELDS)[1], keywords: 'thinking limits' };
    expect(keys(sectionsToShow([agent], 'limits'))).toEqual(['maxSteps', 'think.code', 'grounding']);
    expect(keys(sectionsToShow([agent], 'thinking'))).toEqual(['think.code']);
    expect(sectionsToShow([agent], 'limits porto')).toEqual([]);
  });

  it('finds a setting only the machine may change by what its badge says', () => {
    const fields = [
      ...FIELDS,
      field('Web', 'web.searxngUrl', 'SearXNG URL', 'Your SearXNG server.', { editable: false }),
    ];
    const sections = fieldSections(fields);
    expect(READ_ONLY_TEXT).toBe('Set in config.toml on the machine');
    expect(keys(sectionsToShow(sections, 'config.toml'))).toEqual(['web.searxngUrl']);
    expect(keys(sectionsToShow(sections, 'set on the machine'))).toEqual(['web.searxngUrl']);
  });

  it('keeps a setting that holds an error or an unsaved value, whatever the search', () => {
    const held = new Set(['models.code']);
    const shown = sectionsToShow(SECTIONS, 'voice', held);
    expect(titles(shown)).toEqual(['Models', 'Voice']);
    expect(keys(shown)).toEqual(['models.code', 'voice.speak']);
    // It is not a match of its own: a search that leaves nothing else still shows it, and no search shows everything.
    expect(keys(sectionsToShow(SECTIONS, 'no such setting', held))).toEqual(['models.code']);
    expect(sectionsToShow(SECTIONS, '', held)).toEqual(SECTIONS);
  });
});

describe("a setting's row while it has something to show", () => {
  const text = FIELDS[0];
  const number = FIELDS[2];
  const idle = { saved: '', saving: false, failed: false, entryError: false };

  it('holds nothing before it is touched, or once what was typed is what is saved', () => {
    expect(fieldHolds(text, idle)).toBe(false);
    expect(fieldHolds(text, { ...idle, draft: '' })).toBe(false);
    expect(fieldHolds(text, { ...idle, draft: 'local/qwen', saved: 'local/qwen' })).toBe(false);
  });

  it('holds a value that was typed and not saved yet', () => {
    expect(fieldHolds(text, { ...idle, draft: 'local/qwen' })).toBe(true);
    expect(fieldHolds(number, { ...idle, saved: 30, draft: 31 })).toBe(true);
    expect(fieldHolds(number, { ...idle, saved: 30, draft: 30 })).toBe(false);
  });

  it('holds a save that is on its way, and one the server refused', () => {
    expect(fieldHolds(text, { ...idle, saving: true })).toBe(true);
    expect(fieldHolds(text, { ...idle, failed: true })).toBe(true);
  });

  it('holds a number field whose text is not a number', () => {
    expect(fieldHolds(number, { ...idle, saved: 30, draft: null, entryError: true })).toBe(true);
    expect(fieldHolds(number, { ...idle, saved: 30, draft: null })).toBe(false);
  });
});

const MODELS: ModelChoice[] = [
  {
    id: 'local/ornith-35b-gguf',
    label: 'local/ornith-35b-gguf',
    lab: 'unknown',
    location: 'local',
    cost: 'free',
    detail: 'loaded',
  },
  {
    id: 'openrouter/qwen/qwen3-coder',
    label: 'openrouter/qwen/qwen3-coder',
    name: 'Qwen: Qwen3 Coder',
    lab: 'qwen',
    location: 'remote',
    cost: 'free',
  },
];

describe('a model setting', () => {
  it('is a model key that holds text', () => {
    expect(isModelField({ key: 'models.code', kind: 'text' })).toBe(true);
    expect(isModelField({ key: 'models.agent', kind: 'text' })).toBe(true);
    expect(isModelField({ key: 'local.models', kind: 'text' })).toBe(false);
    expect(isModelField({ key: 'models.code', kind: 'bool' })).toBe(false);
  });

  it("can be cleared only where empty means something: the conversation's model, or the chat model", () => {
    expect(clearsModel('models.agent')).toBe(true);
    expect(clearsModel('models.assistant')).toBe(true);
    expect(clearsModel('models.code')).toBe(false);
    expect(clearsModel('models.fast')).toBe(false);
  });

  it("agrees with the engine's settings: which hold a model, and which of those it saves empty", () => {
    const models = CONFIG_FIELDS.filter(isModelField);
    expect(models.map((f) => f.key)).toEqual([
      'models.code',
      'models.work',
      'models.chat',
      'models.ask',
      'models.heavy',
      'models.agent',
      'models.assistant',
      'models.fast',
    ]);
    for (const f of models) expect(clearsModel(f.key), f.key).toBe(parseFieldInput(f, '').ok);
  });

  it('reads the model list again after a model, provider or local-server setting is saved, and after no other', () => {
    for (const key of ['models.code', 'models.agent', 'local.models', 'local.port', 'local.start', 'providers.x.key'])
      expect(changesModelList(key), key).toBe(true);
    for (const key of ['maxSteps', 'think.code', 'voice.speak', 'web.provider', 'ui.background', 'userName'])
      expect(changesModelList(key), key).toBe(false);
    // Every setting in the Models and Local server sections changes it.
    const listed = CONFIG_FIELDS.filter((f) => f.section === 'Models' || f.section === 'Local server');
    for (const f of listed) expect(changesModelList(f.key), f.key).toBe(true);
  });

  it("shows the model's readable name, its lab and where it runs, once the list holds it", () => {
    expect(modelButtonFacts(MODELS, 'openrouter/qwen/qwen3-coder')).toEqual({
      name: 'Qwen3 Coder',
      lab: 'qwen',
      where: 'Remote',
    });
    // An unknown lab is left out.
    expect(modelButtonFacts(MODELS, 'local/ornith-35b-gguf')).toEqual({ name: 'Ornith 35B', where: 'Local' });
    // Before the list arrives, or for a model it does not hold, the name is read from the id.
    expect(modelButtonFacts(undefined, 'smoke/Ornith-1.5-35B-A3B')).toEqual({ name: 'Ornith 1.5 35B-A3B' });
    expect(modelButtonFacts(MODELS, 'smoke/Ornith-1.5-35B-A3B')).toEqual({ name: 'Ornith 1.5 35B-A3B' });
    expect(modelButtonFacts(MODELS, '')).toEqual({ name: SESSION_MODEL_TEXT });
    expect(SESSION_MODEL_TEXT).toBe("The conversation's model");
    expect(modelButtonFacts(MODELS, '', 'models.agent')).toEqual({ name: SESSION_MODEL_TEXT });
    expect(modelButtonFacts(MODELS, '', 'models.assistant')).toEqual({ name: CHAT_MODEL_TEXT });
    expect(CHAT_MODEL_TEXT).toBe('The chat model');
    expect(modelButtonFacts(MODELS, 'local/ornith-35b-gguf', 'models.assistant').name).toBe('Ornith 35B');
  });
});

describe("a text setting's width", () => {
  const width = (key: string, label: string) => textFieldWidth({ key, label });

  it('is a middle width for a short value: a name', () => {
    expect(width('voice.name', 'Voice name')).toBe('middle');
    expect(width('userName', 'Your name')).toBe('middle');
    expect(width('location', 'Your location')).toBe('middle');
  });

  it('is the whole row for a path, an address or a command', () => {
    expect(width('local.models', 'Models folder')).toBe('full');
    expect(width('web.searxngUrl', 'SearXNG URL')).toBe('full');
    expect(width('local.binaryPath', 'llama-server')).toBe('full');
    expect(width('hooks.stop', 'Stop command')).toBe('full');
  });

  it('reads whole words, so a name that only contains one is still short', () => {
    expect(width('profile', 'Profile')).toBe('middle');
    expect(width('direction', 'Reading direction')).toBe('middle');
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
    expect(getCollapsed('recent')).toBe(false);
  });

  it('opens when the owner jumps to it from the section list, and that is remembered', () => {
    const storage = memory({ 'quail.settings.local-server.collapsed': 'true' });
    vi.stubGlobal('localStorage', storage);
    loadSidebar(storage);
    unfoldSection('Local server');
    expect(getCollapsed('settings.local-server')).toBe(false);
    expect(storage.values['quail.settings.local-server.collapsed']).toBe('false');
  });

  it('is left as it is by a jump when it is already open: nothing is written', () => {
    const storage = memory();
    vi.stubGlobal('localStorage', storage);
    loadSidebar(storage);
    unfoldSection('Models');
    expect(storage.values).toEqual({});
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

  describe('the reading line, how far below the top of the scrolling area a heading counts as reached', () => {
    // A window 1000px tall over a page 5000px long, which scrolls 4000px; a quarter of the window is 250px.
    const page = { clientHeight: 1000, scrollHeight: 5000 };
    const line = (scrollTop: number, over = page) => readingLine({ ...over, scrollTop });

    it('is the top while the page has not scrolled, so the first section is marked, however short it is', () => {
      expect(line(0)).toBe(0);
      // The owner's fresh load: Appearance's heading at 84px and Models' at 232px, inside the window's first quarter.
      expect(sectionInView(tops(84, 232, 900), line(0))).toBe('s0');
    });

    it('comes down with the page to a quarter of the way, and stays there mid-page', () => {
      expect(line(100)).toBe(100);
      expect(line(250)).toBe(250);
      expect(line(2000)).toBe(250);
      // Models is marked once its heading has come up past the line.
      expect(sectionInView(tops(84 - 150, 232 - 150, 900 - 150), line(150))).toBe('s1');
    });

    it('goes on down to the bottom as the page runs out, so the last sections are marked as they come into view', () => {
      expect(line(3250)).toBe(250);
      expect(line(3700)).toBe(700);
      expect(line(4000)).toBe(1000);
      // At the end, a short last section whose heading is in the window is the one marked.
      expect(sectionInView(tops(-600, 100, 900), line(4000))).toBe('s2');
    });

    it('runs from top to bottom as a page less than two windows long scrolls, and is the top on one that does not', () => {
      const short = { clientHeight: 1000, scrollHeight: 1500 };
      expect(line(0, short)).toBe(0);
      expect(line(250, short)).toBe(500);
      expect(line(500, short)).toBe(1000);
      expect(line(0, { clientHeight: 1000, scrollHeight: 600 })).toBe(0);
    });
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

  it('says so when the search matches nothing, with a button that clears it', () => {
    const out = view({ startQuery: 'no such setting' });
    expect(out).toContain(NO_MATCH_TEXT);
    expect(out).toMatch(/<button\b[^>]*>.*?Clear search.*?<\/button>/s);
    expect(view()).not.toContain(NO_MATCH_TEXT);
    expect(view()).not.toMatch(/Clear search/);
  });

  it('announces it from an element that is always there, with the button outside what is read out', () => {
    /** The status element inside the empty line: a screen reader announces a change to one it already knows. */
    const status = (out: string) =>
      out.match(/<div class="settings-empty">\s*<([a-z]+)\b[^>]*role="status"[^>]*>(.*?)<\/\1>(.*?)<\/div>/s);
    const none = status(view());
    expect(none?.[2]).toBe('');
    expect(none?.[3]).toBe('');
    const empty = status(view({ startQuery: 'no such setting' }));
    expect(empty?.[2].replace(/<[^>]+>/g, '')).toBe(NO_MATCH_TEXT);
    expect(empty?.[2]).not.toMatch(/<button/);
    expect(empty?.[3]).toMatch(/<button\b[^>]*>.*?Clear search.*?<\/button>/s);
  });

  it('keeps a row showing while it holds an error or an unsaved value, though the search does not match it', () => {
    const out = renderToStaticMarkup(
      createElement(SettingsSections, {
        sections: fieldPageSections(FIELDS, async () => undefined),
        query: 'voice',
        onQuery: () => {},
        layout: 'wide',
        held: new Set(['models.code']),
      }),
    );
    expect(isHidden(tag(out, 'settings-models'))).toBe(false);
    expect(isHidden(tag(out, 'settings-voice'))).toBe(false);
    expect(isHidden(tag(out, 'settings-agent'))).toBe(true);
    const rows = [...out.matchAll(/<div\b[^>]*class="field-row field-block"[^>]*>/g)].map((m) => m[0]);
    // Code model (held) and Speak replies (the match); Subagent model, in the same section, stays hidden.
    expect(rows.map((row) => !isHidden(row))).toEqual([true, false, false, false, false, true]);
    const nav = out.match(/<nav\b[^>]*>(.*?)<\/nav>/s)?.[1] ?? '';
    expect([...nav.matchAll(/<button\b[^>]*>(.*?)<\/button>/g)].map((m) => m[1])).toEqual(['Models', 'Voice']);
  });

  it('keeps a pinned section open and says it cannot be folded, whatever was remembered', () => {
    loadSidebar(memory({ 'quail.settings.engine.collapsed': 'true' }));
    const engine = (isPinnedOpen: boolean) =>
      view({ after: [{ title: 'Engine', items: [], isPinnedOpen, body: () => 'The engine stopped.' }] });
    const folded = engine(false);
    expect(isHidden(tag(folded, 'settings-engine-body'))).toBe(true);
    expect(fold(folded, 'settings-engine')).toContain('aria-expanded="false"');
    const pinned = engine(true);
    expect(isHidden(tag(pinned, 'settings-engine-body'))).toBe(false);
    expect(fold(pinned, 'settings-engine')).toContain('aria-expanded="true"');
    expect(fold(pinned, 'settings-engine')).toContain('aria-disabled="true"');
    // The chevron says a heading folds; a pinned one has none.
    const heading = (out: string) =>
      out.match(/<h2\b[^>]*><button\b[^>]*aria-controls="settings-engine-body".*?<\/h2>/s)?.[0];
    expect(heading(folded)).toContain('settings-chevron');
    expect(heading(pinned)).not.toContain('settings-chevron');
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

  it("draws a setting's dropdown as Astryx's filled, borderless trigger, like the selectors on Home", () => {
    const out = view({ layout: 'narrow' });
    const selectors = [...out.matchAll(/<div\b[^>]*class="astryx-selector [^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(selectors[1]).toContain('data-variant="secondary"');
    // The section selector sits beside the search box in the bar, so it keeps a field's border like its neighbour.
    expect(selectors[0]).not.toContain('data-variant="secondary"');
  });

  it('marks a text field that holds a short value, and leaves one that holds a path the whole row', () => {
    const fields = [
      field('You', 'userName', 'Your name', 'What quail calls you.'),
      field('Local server', 'local.models', 'Models folder', 'The folder of GGUF models.'),
    ];
    const out = view({ fields });
    const inputs = [...out.matchAll(/<div\b[^>]*class="astryx-text-input [^"]*"[^>]*>/g)].map((m) => m[0]);
    // The search box, then the two fields.
    expect(inputs).toHaveLength(3);
    expect(inputs[0]).not.toContain('field-text');
    expect(inputs[1]).toMatch(/class="[^"]* field-text"/);
    expect(inputs[2]).not.toContain('field-text');
  });

  it('shows each model setting as a button that opens the Model picker, never a field a typo could save', () => {
    const fields = [
      field('Models', 'models.code', 'Code model', 'The model that edits and runs code.', {
        value: 'openrouter/qwen/qwen3-coder',
      }),
      field('Models', 'models.agent', 'Subagent model', 'The model subagents run on.'),
      field('Models', 'models.assistant', 'Assistant model', 'The model for what the assistant does by itself.'),
    ];
    const models = { loaded: { data: { models: MODELS, defaults: {} }, reload: () => {} }, onOpenChange: () => {} };
    const out = view({ fields, models });
    // The search box is the only text field.
    expect(out.match(/<input\b/g)).toHaveLength(1);
    const buttons = [...out.matchAll(/<button\b[^>]*class="[^"]*\bmodel-setting-button\b[^"]*"[^>]*>.*?<\/button>/gs)];
    expect(buttons).toHaveLength(3);
    const [code, agent, assistant] = buttons.map((m) => m[0]);
    // Its name, lab and where it runs; its whole id is its tooltip.
    expect(
      code
        .replace(/<[^>]+>/g, ' ')
        .split(/\s+/)
        .filter(Boolean),
    ).toEqual(['Qwen3', 'Coder', 'qwen', 'Remote']);
    expect(code).toContain('aria-label="Code model: Qwen3 Coder"');
    const describedBy = code.match(/aria-describedby="([^"]+)"/)?.[1].split(' ') ?? [];
    expect(describedBy.map((id) => tag(out, id))).toEqual(
      expect.arrayContaining([expect.stringMatching(/data-astryx-tooltip-description/)]),
    );
    expect(out).toMatch(/data-astryx-tooltip-description=""[^>]*>openrouter\/qwen\/qwen3-coder</);
    // The field's name labels the button, and its description describes it.
    const id = code.match(/\bid="([^"]+)"/)?.[1];
    expect(out).toMatch(new RegExp(`<label\\b[^>]*for="${id}"[^>]*>(<span[^>]*>)?Code model<`));
    expect(out).toMatch(/<span id="([^"]+)"[^>]*>(<span[^>]*>)?The model that edits and runs code\.</);
    // An empty subagent model is the conversation's own, and there is nothing to clear.
    expect(agent).toContain(SESSION_MODEL_TEXT.replace("'", '&#x27;'));
    expect(assistant).toContain(CHAT_MODEL_TEXT);
    expect(out).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>).)*Clear</s);
  });

  it("anchors each model setting's menu to its button, and tells the page when it opens and closes", () => {
    const fields = [field('Models', 'models.code', 'Code model', 'The model that edits and runs code.')];
    const onOpenChange = vi.fn();
    pickers.length = 0;
    view({ fields, models: { loaded: { reload: () => {} }, onOpenChange } });
    expect(pickers).toHaveLength(1);
    expect(pickers[0].anchorRef).toEqual({ current: null });
    pickers[0].onOpen?.();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    pickers[0].onClose?.();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('offers to clear the subagent model once it names one, and only that model setting', () => {
    const fields = [
      field('Models', 'models.code', 'Code model', 'The model that edits and runs code.', { value: 'local/a' }),
      field('Models', 'models.agent', 'Subagent model', 'The model subagents run on.', { value: 'local/a' }),
    ];
    const out = view({ fields });
    expect(out.match(/<button\b[^>]*aria-label="Clear the subagent model"/g)).toHaveLength(1);
  });

  it('names the model from its id while the list loads, and is off for a setting only the machine may change', () => {
    const fields = [
      field('Models', 'models.code', 'Code model', 'The model that edits and runs code.', {
        value: 'smoke/Ornith-1.5-35B-A3B',
        editable: false,
      }),
    ];
    const button = view({ fields }).match(/<button\b[^>]*\bmodel-setting-button\b[^>]*>.*?<\/button>/s)?.[0] ?? '';
    expect(button).toContain('Ornith 1.5 35B-A3B');
    expect(button).toMatch(/<button\b[^>]*(disabled|aria-disabled="true")/);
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

  it('draws two sections of one name as one, which a search and a fold then treat as one', () => {
    const speak = FIELDS.filter((f) => f.section === 'Voice');
    const device = { label: 'On this device', key: '', help: '' };
    const own: PageSection = {
      title: 'Voice',
      items: [device],
      keywords: 'talk',
      body: (matches) => createElement('p', { hidden: !matches(device) }, 'On this device'),
    };
    const joined = joinSections([own, ...fieldPageSections(speak, async () => undefined)]);
    expect(joined.map((s) => [s.title, s.keywords, s.items.map((i) => i.label)])).toEqual([
      ['Voice', 'talk', ['On this device', 'Speak replies']],
    ]);
    const page = (startQuery: string) =>
      renderToStaticMarkup(
        createElement(SettingsView, { fields: speak, onSet: async () => undefined, before: [own], startQuery }),
      );
    expect(page('').match(/id="settings-voice"/g)).toHaveLength(1);
    const found = page('speak replies');
    expect(found).toContain('<p hidden="">On this device</p>');
    expect(found).toMatch(/<div class="field-row field-block"><[^>]*>.*Speak replies/s);
  });

  it('says a choice is kept in the app when it is the app, and in the browser when it is not', () => {
    const never = (() => new Promise(() => {})) as never;
    const desktop = { openSettingsFile: () => {}, engineInfo: never };
    const page = (props: object) =>
      renderToStaticMarkup(createElement(SettingsPage, { request: never, voice: true, ...props }));
    const app = page({ desktop });
    expect(app.match(/Kept in this app/g)).toHaveLength(4);
    expect(app).not.toContain('this browser');
    const browser = page({});
    expect(browser.match(/Kept in this browser/g)).toHaveLength(4);
    expect(browser).not.toContain('Kept in this app');
  });

  it('finds the sections that are not settings by what they are for', () => {
    const never = (() => new Promise(() => {})) as never;
    const desktop = { openSettingsFile: () => {}, engineInfo: never };
    const shown = (query: string, inApp = false) => {
      const out = renderToStaticMarkup(
        createElement(SettingsPage, { request: never, startQuery: query, desktop: inApp ? desktop : undefined }),
      );
      return ['appearance', 'passkeys', 'signed-in-devices', 'engine'].filter((id) => {
        const section = tag(out, `settings-${id}`);
        return section !== '' && !isHidden(section);
      });
    };
    expect(shown('enroll')).toEqual(['passkeys']);
    expect(shown('add a device')).toEqual(['passkeys']);
    expect(shown('sign out')).toEqual(['signed-in-devices']);
    expect(shown('log out')).toEqual(['signed-in-devices']);
    for (const query of ['config.toml', 'log', 'version', 'crash'])
      expect(shown(query, true), query).toEqual(['engine']);
  });
});

describe("the app's Engine section", () => {
  const info = { appVersion: '1.0.0', configPath: '~/.config/quail/config.toml', log: '' };

  it('folds like any other while the engine has run without a stop', () => {
    expect(enginePinnedOpen({ data: info as never })).toBe(false);
    expect(enginePinnedOpen({})).toBe(false);
  });

  it('stays open while it shows why the engine stopped: the notification sends the owner here to read it', () => {
    expect(enginePinnedOpen({ data: { ...info, failure: 'The engine would not start.' } as never })).toBe(true);
    expect(enginePinnedOpen({ data: { ...info, lastExit: { at: 0, code: 1 } } as never })).toBe(true);
  });

  it('stays open while its details could not be read, so the reason and Retry are in sight', () => {
    expect(enginePinnedOpen({ error: 'The app did not answer.' })).toBe(true);
  });
});
