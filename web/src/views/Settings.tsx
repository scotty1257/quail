import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Field as FieldFrame } from '@astryxdesign/core/Field';
import { Heading } from '@astryxdesign/core/Heading';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { List, ListItem } from '@astryxdesign/core/List';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';

import { type ReactNode, type RefObject, useCallback, useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { asThemeName, DARK_THEMES, LIGHT_THEMES, type Scheme, type ThemeName } from '../../../src/art/pagethemes';
import type { FieldWithValue } from '../../../src/engine/protocol/results';
import type { Connection } from '../connection';
import type { DesktopBridge, EngineInfo, KeySaved, KeySource, KeyStatus } from '../desktop';
import { type Next, useFocusAfter } from '../focus';
import { setHomeBackground, useHomeBackground } from '../homebackground';
import { NavArrowDown, NavArrowRight, Search } from '../icons';
import { rowAction, rowSubjects } from '../rowname';
import {
  changesModelList,
  clearsModel,
  currentSection,
  ENGINE_SECTION,
  fieldSections,
  isModelField,
  modelButtonFacts,
  NO_MATCH_TEXT,
  type PickedSection,
  READ_ONLY_TEXT,
  readingLine,
  type Searchable,
  type SettingsSection,
  searchWords,
  sectionId,
  sectionInView,
  sectionLinks,
  sectionOpen,
  sectionOptions,
  sectionPart,
  sectionsToShow,
  textFieldWidth,
  unfoldSection,
} from '../settingspage';
import { disclosure, useCollapsible } from '../sidebar';
import { setTheme, setThemeName, type ThemeChoice, useThemeChoice, useThemePair } from '../theme';
import { setReadAloud, useReadAloud } from '../voice/readaloud';
import { setTalkProgress, useTalkProgress } from '../voice/talkprogress';
import { type LoadedModels, ModelPicker, useModels } from './ModelPicker';
import {
  ErrorLine,
  LoadError,
  type Loaded,
  Loading,
  Page,
  type Request,
  ResultLine,
  RowForm,
  shortDate,
  TYPED_SINCE_TEXT,
  useBackOnline,
  useLoad,
  usePending,
  useTypedSince,
} from './page';
import { schedulesPageSection } from './Schedules';
import { StartRoom } from './StartQuail';
import { ThemeSwatch } from './ThemeSwatch';

export type { FieldWithValue };

type Value = string | number | boolean;

/** How the page is laid out: `wide` has the section sidebar beside the form, `narrow` a section selector above it. */
export type SettingsLayout = 'wide' | 'narrow';

/**
 * The window width from which the sidebar fits beside a form of a readable width, next to the app's own sidebar.
 * Below it (a phone, a narrow window) the sections are a selector above the form.
 */
const WIDE_QUERY = '(min-width: 60rem)';

/** The layout for this window; a static render, which has no window, gets the narrow one. */
function useSettingsLayout(): SettingsLayout {
  return useMediaQuery(WIDE_QUERY) ? 'wide' : 'narrow';
}

/**
 * One section as the page draws it: its name, what a search reads of its settings, and its contents. `body` is told
 * which settings the search leaves, so it can hide the others without unmounting them: a field keeps what was typed
 * and its "Saved." line while a search or a fold has it out of sight.
 */
export interface PageSection extends SettingsSection {
  body: (matches: (item: Searchable) => boolean) => ReactNode;
  /** The section cannot be folded for now: it shows something the owner was sent here to read. */
  isPinnedOpen?: boolean;
}

/** Told when a setting's row starts or stops holding something to show (`fieldHolds`), by its config key. */
type OnHeld = (key: string, held: boolean) => void;

/** How a save ended: the sentence that refused it, or, once it is saved, what else that changes, when it does. */
interface SaveAnswer {
  error?: string;
  note?: string;
}
type OnSet = (key: string, value: Value) => Promise<SaveAnswer | undefined>;

/**
 * The model list the page's model settings share: what their buttons name and their pickers list. `onOpenChange`
 * hears a picker open and close, so the page reads a fresh list as one opens, as home does.
 */
export interface ModelSource {
  loaded: LoadedModels;
  onOpenChange: (open: boolean) => void;
}

/** No list, as in a static render: a model setting names its model from the id, and its picker says it is loading. */
const NO_MODELS: ModelSource = { loaded: { reload: () => {} }, onOpenChange: () => {} };

/**
 * The page's search box, which takes the focus from an error line that goes. What loads under one may start with a
 * button that signs a device out or removes its passkey, where a second Enter must not land.
 */
const searchBox: Next = () => document.querySelector('.settings-tools')?.querySelector('input');

/**
 * The config fields as page sections, one per section name, each field with its control. `onHeld` hears which rows
 * a search must leave in sight; `models` is the list the model settings pick from.
 */
export function fieldPageSections(
  fields: FieldWithValue[],
  onSet: OnSet,
  onHeld?: OnHeld,
  models: ModelSource = NO_MODELS,
): PageSection[] {
  return fieldSections(fields).map((section) => ({
    ...section,
    body: (matches) =>
      section.items.map((f) => (
        <Field key={f.key} field={f} onSet={onSet} onHeld={onHeld} models={models} isHidden={!matches(f)} />
      )),
  }));
}

/** Two sections of one name as one: the first's settings, then the second's. */
const joined = (first: PageSection, second: PageSection): PageSection => ({
  title: first.title,
  items: [...first.items, ...second.items],
  keywords: [first.keywords, second.keywords].filter(Boolean).join(' '),
  isPinnedOpen: first.isPinnedOpen || second.isPinnedOpen,
  body: (matches) => (
    <>
      {first.body(matches)}
      {second.body(matches)}
    </>
  ),
});

/**
 * The sections with those of one name joined, where the first of them stands. The page knows a section by its name (its
 * id, its fold, what a search leaves of it), so two of one name would answer for each other. Voice is both the page's
 * own (this device's switch) and config's (how the terminal speaks).
 */
export function joinSections(sections: PageSection[]): PageSection[] {
  const byTitle = new Map<string, PageSection>();
  for (const section of sections) {
    const first = byTitle.get(section.title);
    byTitle.set(section.title, first ? joined(first, section) : section);
  }
  return [...byTitle.values()];
}

/**
 * The settings, generated from config.fields with the labels and help /settings shows, grouped by section. A
 * machine-only key (auto-approval, the sandbox, what the server runs) is shown read-only: it is changed in config.toml
 * on the machine, never from a browser. `onSet` saves one. `before` and `after` are the page's sections that are not
 * config fields; `startQuery` is what the search box starts with, and `openAt` the section to go to (see
 * SettingsSections).
 */
export function SettingsView({
  fields,
  onSet,
  layout,
  startQuery = '',
  openAt,
  before = [],
  after = [],
  notice,
  models,
}: {
  fields: FieldWithValue[];
  onSet: OnSet;
  layout?: SettingsLayout;
  startQuery?: string;
  openAt?: string;
  before?: PageSection[];
  after?: PageSection[];
  /** A line above the sections: the settings are loading, or could not be read. */
  notice?: ReactNode;
  /** The list the model settings pick from. */
  models?: ModelSource;
}): ReactNode {
  const [query, setQuery] = useState(startQuery);
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
  const onHeld = useCallback<OnHeld>((key, isHeld) => {
    setHeld((before) => {
      if (before.has(key) === isHeld) return before;
      const next = new Set(before);
      if (isHeld) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const measured = useSettingsLayout();
  return (
    <SettingsSections
      sections={joinSections([...before, ...fieldPageSections(fields, onSet, onHeld, models), ...after])}
      query={query}
      onQuery={setQuery}
      layout={layout ?? measured}
      openAt={openAt}
      held={held}
      notice={notice}
    />
  );
}

/** The nearest element above `el` that scrolls: the shell's main area. */
function scrollParent(el: HTMLElement | null): HTMLElement | undefined {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  }
  return undefined;
}

/**
 * Follows the page as it scrolls. Returns the id of the section the reader is in (the first one before the page has
 * been measured, as in a static render) and a way to jump to a section: it scrolls there at once, marks it, and moves
 * focus to its heading so the keyboard carries on from there.
 */
function useSectionInView(
  ids: string[],
  root: RefObject<HTMLElement | null>,
): [string | undefined, (id: string) => void] {
  const [current, setCurrent] = useState<string>();
  const picked = useRef<PickedSection | undefined>(undefined);
  const idList = ids.join(' ');

  const measure = useCallback(() => {
    const scroller = scrollParent(root.current);
    if (!scroller) return;
    const shown = idList.split(' ').filter(Boolean);
    const tops = shown.flatMap((id) => {
      const section = document.getElementById(id);
      return section ? [{ id, top: section.getBoundingClientRect().top }] : [];
    });
    const { scrollTop, clientHeight, scrollHeight } = scroller;
    const line = scroller.getBoundingClientRect().top + readingLine({ scrollTop, clientHeight, scrollHeight });
    const inView = sectionInView(tops, line);
    setCurrent(currentSection({ ids: shown, inView, picked: picked.current, scrollTop: scroller.scrollTop }));
  }, [idList, root]);

  useEffect(() => {
    const scroller = scrollParent(root.current);
    measure();
    scroller?.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      scroller?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [measure, root]);

  const goTo = useCallback(
    (id: string) => {
      const section = document.getElementById(id);
      const scroller = scrollParent(root.current);
      if (!section || !scroller) return;
      // At once, not smoothly: where the page stops is read on the next line, and it must have stopped by then.
      section.scrollIntoView({ block: 'start', behavior: 'instant' });
      picked.current = { id, scrollTop: scroller.scrollTop };
      setCurrent(id);
      section.querySelector<HTMLElement>('.settings-fold')?.focus({ preventScroll: true });
    },
    [root],
  );

  return [current !== undefined && ids.includes(current) ? current : ids[0], goTo];
}

/** The sidebar of a wide window: a button per section that jumps to it, the section in view marked. */
function SectionNav({
  links,
  current,
  onGo,
}: {
  links: { id: string; title: string }[];
  current?: string;
  onGo: (id: string) => void;
}) {
  return (
    <nav className="settings-nav" aria-label="Settings sections">
      <ul>
        {links.map((link) => (
          <li key={link.id}>
            <button
              type="button"
              className="settings-nav-item"
              aria-current={link.id === current ? 'location' : undefined}
              onClick={() => onGo(link.id)}
            >
              {link.title}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * One section: a heading that is the button folding it, then its contents. The fold is remembered in this browser.
 * While a search is active the section is open whatever was remembered, so a match is never out of sight, and
 * folding it then lasts for that search alone: `foldedAt` is the search it was folded during, and another search,
 * or none, opens it again. A section the search leaves out is hidden whole. A pinned section is open whatever was
 * remembered and its heading says it does not fold: it keeps the button, which a jump from the list focuses, but
 * not the chevron or the click.
 */
function Section({
  title,
  query,
  foldedAt,
  onFoldedAt,
  isHidden,
  isPinnedOpen = false,
  children,
}: {
  title: string;
  query: string;
  foldedAt?: string;
  onFoldedAt: (query: string | undefined) => void;
  isHidden: boolean;
  isPinnedOpen?: boolean;
  children: ReactNode;
}) {
  const id = sectionId(title);
  const bodyId = `${id}-body`;
  const remembered = useCollapsible(sectionPart(title));
  const searching = searchWords(query).length > 0;
  const isOpen =
    isPinnedOpen || sectionOpen({ collapsed: remembered.isCollapsed, searching, foldedInSearch: foldedAt === query });
  const fold = searching
    ? { isCollapsed: !isOpen, onCollapsedChange: (collapsed: boolean) => onFoldedAt(collapsed ? query : undefined) }
    : remembered;
  const Chevron = isOpen ? NavArrowDown : NavArrowRight;
  return (
    <section id={id} className="settings-section" hidden={isHidden}>
      <Heading level={2}>
        {isPinnedOpen ? (
          <button type="button" className="settings-fold" aria-expanded aria-controls={bodyId} aria-disabled>
            {title}
          </button>
        ) : (
          <button type="button" className="settings-fold" {...disclosure(fold, bodyId)}>
            {title}
            <Chevron className="settings-chevron" aria-hidden />
          </button>
        )}
      </Heading>
      <div id={bodyId} className="settings-body" hidden={!isOpen}>
        {children}
      </div>
    </section>
  );
}

/**
 * The settings page's body: the search box and the section list (a sidebar that stays in view on a wide window, a
 * selector on a narrow one), then every section. The search hides what it does not match, except the rows in `held`
 * (the config keys of settings showing an error or an unsaved value), and says so when nothing is left. The page goes
 * once to the section named `openAt`, when the caller first gives it.
 */
export function SettingsSections({
  sections,
  query,
  onQuery,
  layout,
  openAt,
  held,
  notice,
}: {
  sections: PageSection[];
  query: string;
  onQuery: (query: string) => void;
  layout: SettingsLayout;
  openAt?: string;
  held?: ReadonlySet<string>;
  notice?: ReactNode;
}): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  // Each section's fold during a search, by its name: the search it was folded during.
  const [foldedAt, setFoldedAt] = useState<Record<string, string | undefined>>({});
  const shown = sectionsToShow<Searchable>(sections, query, held);
  const links = sectionLinks(shown);
  const [current, goTo] = useSectionInView(
    links.map((l) => l.id),
    root,
  );
  const isEmpty = shown.length === 0;

  /** Jumps to a section, opening it first if it is folded: the page must be its full length before it scrolls. */
  const jumpTo = (id: string) => {
    const title = links.find((l) => l.id === id)?.title;
    if (title !== undefined) {
      flushSync(() => {
        unfoldSection(title);
        setFoldedAt((before) => ({ ...before, [title]: undefined }));
      });
    }
    goTo(id);
  };
  const jump = useRef(jumpTo);
  jump.current = jumpTo;
  useEffect(() => {
    if (openAt === undefined) return;
    // After this render's effects: the shell's own puts a new page at its top, and jumpTo renders at once.
    const timer = setTimeout(() => jump.current(sectionId(openAt)));
    return () => clearTimeout(timer);
  }, [openAt]);

  /** The button goes with the search it clears, so the focus it held goes to the search box, not to nothing. */
  const clearSearch = () => {
    onQuery('');
    search.current?.focus();
  };

  return (
    <div ref={root} className={`settings settings-${layout}`}>
      <div className="settings-tools">
        <TextInput
          ref={search}
          type="search"
          label="Search settings"
          isLabelHidden
          placeholder="Search settings"
          startIcon={Search}
          hasClear
          value={query}
          onChange={onQuery}
        />
        {links.length > 0 &&
          (layout === 'wide' ? (
            <SectionNav links={links} current={current} onGo={jumpTo} />
          ) : (
            <Selector
              label="Section"
              isLabelHidden
              options={sectionOptions(shown)}
              value={current ?? links[0].id}
              onChange={(id) => {
                if (id !== null) jumpTo(id);
              }}
            />
          ))}
      </div>
      <div className="settings-form">
        {notice}
        {sections.map((section) => {
          const match = shown.find((s) => s.title === section.title);
          return (
            <Section
              key={section.title}
              title={section.title}
              query={query}
              foldedAt={foldedAt[section.title]}
              onFoldedAt={(at) => setFoldedAt((before) => ({ ...before, [section.title]: at }))}
              isHidden={!match}
              isPinnedOpen={section.isPinnedOpen}
            >
              {section.body((item) => match?.items.includes(item) ?? false)}
            </Section>
          );
        })}
        {/* The status element is always in the page, empty until there is something to say: a screen reader
            announces a change to an element it already knows, and may miss one that arrives with its text. The
            button is beside it, not in it, so it is not read out as part of the message. */}
        <div className="settings-empty">
          <p className="settings-status" role="status">
            {isEmpty ? NO_MATCH_TEXT : ''}
          </p>
          {isEmpty && <Button variant="ghost" size="sm" label="Clear search" onClick={clearSearch} />}
        </div>
      </div>
    </div>
  );
}

/**
 * What to send to config.set when a field changes, or undefined for nothing: the same key and value the page sent
 * before it used Astryx fields. Text saves without the spaces around it, as the engine keeps it, and only when it
 * differs from the last saved value; a number is clamped to the field's own min and max (the bounds the server checks)
 * and never NaN; a switch sends its boolean; a choice its string.
 */
export function valueToSave(field: FieldWithValue, next: Value | null, saved: Value | undefined): Value | undefined {
  if (next === null) return undefined;
  if (field.kind === 'bool') return typeof next === 'boolean' ? next : undefined;
  if (field.kind === 'choice') return typeof next === 'string' ? next : undefined;
  if (field.kind === 'number') {
    if (typeof next !== 'number' || !Number.isFinite(next)) return undefined;
    const clamped = Math.min(field.max ?? next, Math.max(field.min ?? next, next));
    return clamped === saved ? undefined : clamped;
  }
  if (typeof next !== 'string') return undefined;
  const before = String(saved ?? '');
  const text = next.trim();
  return next === before || text === before ? undefined : text;
}

/** The sentence under a number field whose text is not a number it takes; undefined when it was fine. */
export function numberEntryMessage(error: { kind: string } | null): string | undefined {
  if (error?.kind === 'fractional') return 'Enter a whole number.';
  return error?.kind === 'unreadable' ? 'Enter a number.' : undefined;
}

/**
 * The entry error after a key in a number field. Editing the text ends the old rejection at once, whether or not a
 * save follows (a value equal to the saved one sends nothing, so no commit would clear it); a commit that still is
 * not a number reports it again. Tab and Enter only commit, so they keep it.
 */
export function entryErrorAfterKey(current: string | undefined, key: string): string | undefined {
  return key === 'Tab' || key === 'Enter' || key === 'Shift' ? current : undefined;
}

/**
 * Whether a setting's row has something the owner must not lose sight of, so a search keeps it showing: a value
 * typed and not saved yet (`draft`, undefined until the field is edited), a save on its way, a save the server
 * refused, or a number field whose text is not a number.
 */
export function fieldHolds(
  field: FieldWithValue,
  state: { draft?: Value | null; saved: Value | undefined; saving: boolean; failed: boolean; entryError: boolean },
): boolean {
  const unsaved = state.draft !== undefined && valueToSave(field, state.draft, state.saved) !== undefined;
  return unsaved || state.saving || state.failed || state.entryError;
}

/**
 * A model setting: a button naming the model (its readable name, lab, and Local or Remote, the whole id its tooltip)
 * that opens the Model picker, so only a model the engine lists can be saved. Typing in the picker's filter box
 * finds a model by its id as well as its name. One that may be empty (clearsModel) can be cleared beside it.
 */
function ModelSetting({
  field,
  model,
  change,
  models,
}: {
  field: FieldWithValue;
  model: string;
  change: (next: Value | null) => void;
  models: ModelSource;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const show = (isOpen: boolean) => {
    setOpen(isOpen);
    models.onOpenChange(isOpen);
  };
  const choose = (next: string) => {
    show(false);
    change(next);
  };
  const facts = modelButtonFacts(models.loaded.data?.models, model, field.key);
  const disabled = !field.editable;
  return (
    <FieldFrame
      label={field.label}
      description={field.help}
      inputID={id}
      descriptionID={`${id}-help`}
      isDisabled={disabled}
    >
      <div className="model-setting">
        <Button
          id={id}
          className="model-setting-button"
          variant="secondary"
          label={`${field.label}: ${facts.name}`}
          aria-describedby={`${id}-help`}
          tooltip={model || undefined}
          isDisabled={disabled}
          endContent={<Icon icon="chevronDown" size="sm" />}
          // The model menu opens at this button and owns its toggle, so it has no click handler of its own.
          ref={button}
        >
          <span>{facts.name}</span>
          {facts.lab && <span className="model-setting-fact">{facts.lab}</span>}
          {facts.where && <span className="model-setting-fact">{facts.where}</span>}
        </Button>
        {clearsModel(field.key) && model !== '' && !disabled && (
          <Button variant="ghost" size="sm" label={`Clear the ${field.label.toLowerCase()}`} onClick={() => choose('')}>
            Clear
          </Button>
        )}
      </div>
      <ModelPicker
        open={open}
        onClose={() => show(false)}
        onOpen={() => show(true)}
        anchorRef={button}
        loaded={models.loaded}
        current={model}
        onPick={choose}
      />
    </FieldFrame>
  );
}

/**
 * The one-line control for a field's kind; every change goes to `change`. A switch, a dropdown and a model setting
 * show `value`, so a refused change goes back by itself. A text or number field saves on Enter or when it is left, so
 * what is in it meanwhile is its own and goes to `onDraft` (null for a number's text until it is read, undefined when
 * it is given up), and whether a number field refused its text to `onEntryError`. Until it is edited (`isEdited`) it
 * shows `value` too, which changes when the settings are read again. A machine-only field is disabled.
 */
function FieldControl({
  field,
  value,
  isEdited,
  change,
  onDraft,
  onEntryError,
  models,
}: {
  field: FieldWithValue;
  value: Value | undefined;
  isEdited: boolean;
  change: (next: Value | null) => void;
  onDraft: (next: Value | null | undefined) => void;
  onEntryError: (hasError: boolean) => void;
  models: ModelSource;
}) {
  const disabled = !field.editable;
  const valueText = String(value ?? '');
  const valueNumber = typeof value === 'number' ? value : null;
  const [text, setText] = useState(valueText);
  const [number, setNumber] = useState(valueNumber);
  // Astryx's number field keeps what was typed until it is left, and would then save it over a value read again since.
  // While it has the focus a new one takes its place, and the focus with it.
  const [numberKey, setNumberKey] = useState(0);
  const [hasFocus, setHasFocus] = useState(false);
  if (!isEdited && text !== valueText) setText(valueText);
  if (!isEdited && number !== valueNumber) {
    setNumber(valueNumber);
    if (hasFocus) setNumberKey(numberKey + 1);
  }
  // The latest value the number field reports, read by the commit that follows it in the same event.
  const numberRef = useRef(number);
  useEffect(() => {
    numberRef.current = number;
  }, [number]);
  const [entryError, setEntryError] = useState<string>();
  // Whether the number field holds text it refused, also once a key has cleared `entryError`.
  const isRefused = useRef(false);
  // Whether the number field is empty. Astryx says nothing of that and shows its last number again once it is left,
  // which is an old one when the settings were read again meanwhile.
  const isEmptied = useRef(false);
  const hasEntryError = entryError !== undefined;
  useEffect(() => onEntryError(hasEntryError), [hasEntryError, onEntryError]);
  if (isModelField(field)) {
    return <ModelSetting field={field} model={valueText} change={change} models={models} />;
  }
  if (field.kind === 'bool') {
    return (
      <Switch
        label={field.label}
        description={field.help}
        size="sm"
        value={value === true}
        isDisabled={disabled}
        onChange={change}
      />
    );
  }
  if (field.kind === 'choice') {
    return (
      <Selector
        label={field.label}
        description={field.help}
        options={(field.choices ?? []).map((c) => ({ value: c, label: c }))}
        variant="secondary"
        controlClassName="field-select"
        value={valueText}
        isDisabled={disabled}
        onChange={change}
      />
    );
  }
  if (field.kind === 'number') {
    /** Saves the number the field has read. Text it refused stays in it, unsaved, and an empty field saves nothing. */
    const commitNumber = () => {
      if (isRefused.current || isEmptied.current) return;
      onDraft(numberRef.current);
      change(numberRef.current);
    };
    return (
      <NumberInput
        key={numberKey}
        hasAutoFocus={hasFocus}
        label={field.label}
        description={field.help}
        value={number}
        min={field.min}
        max={field.max}
        controlClassName="field-number"
        isDisabled={disabled}
        entryErrorBehavior="blur-or-enter"
        status={entryError ? { type: 'error', message: entryError } : undefined}
        onEntryErrorChange={(error) => {
          isRefused.current = error !== null;
          setEntryError(numberEntryMessage(error));
        }}
        onInput={(e) => {
          isEmptied.current = (e.target as HTMLInputElement).value.trim() === '';
          onDraft(null);
        }}
        onKeyDown={(e) => setEntryError((current) => entryErrorAfterKey(current, e.key))}
        // Astryx calls onChange for every arrow-key, wheel or stepper step, but main saved on commit (blur or Enter), so
        // a run of steps is one save and one "Saved." rather than a write per step.
        onChange={(next) => {
          setEntryError(undefined);
          isEmptied.current = false;
          setNumber(next);
          numberRef.current = next;
          onDraft(next);
        }}
        onFocus={() => setHasFocus(true)}
        onBlur={() => {
          setHasFocus(false);
          if (!isEmptied.current) return commitNumber();
          isEmptied.current = false;
          onDraft(undefined);
          // Nothing to save, but a refusal was about a number that is no longer in the field.
          change(valueNumber);
        }}
        onEnter={commitNumber}
      />
    );
  }
  /** Saves what was typed and shows it as it is saved. A field that was only visited is left as it is. */
  const commitText = () => {
    if (text !== valueText) {
      setText(text.trim());
      onDraft(text.trim());
    }
    change(text);
  };
  return (
    <TextInput
      label={field.label}
      description={field.help}
      value={text}
      controlClassName={textFieldWidth(field) === 'middle' ? 'field-text' : undefined}
      isDisabled={disabled}
      onChange={(next) => {
        setText(next);
        onDraft(next);
      }}
      onBlur={commitText}
      // Astryx leaves out the Enter that ends an input method's composition.
      onEnter={commitText}
    />
  );
}

/** What came of a row's last save: the line under its control, and the value that was sent. */
interface SaveResult {
  text: string;
  failed: boolean;
  value: Value;
}

/** The line under a setting once it is saved, with what else the save changes. */
function savedText(field: FieldWithValue, note?: string): string {
  const saved = field.applies === 'restart' ? 'Saved. It applies when Quail restarts.' : 'Saved.';
  return note ? `${saved} ${note}` : saved;
}

/**
 * What a row still says once the settings are read again, after the connection was lost. A save whose answer was lost
 * did reach the engine when the setting now holds its value, and the setting says what else that save changed; a "Saved."
 * goes when it holds another, changed elsewhere.
 */
function resultOnceRead(last: SaveResult | undefined, field: FieldWithValue): SaveResult | undefined {
  if (!last) return undefined;
  if (last.value !== field.value) return last.failed ? last : undefined;
  return last.failed ? { ...last, text: savedText(field, field.note), failed: false } : last;
}

/**
 * A setting's row. `isHidden` takes it out of sight (a search that does not match it) with its state kept. `onHeld`
 * hears when the row starts and stops holding something to show (`fieldHolds`), which is when a search must not
 * hide it.
 */
function Field({
  field,
  onSet,
  onHeld,
  models,
  isHidden = false,
}: {
  field: FieldWithValue;
  onSet: OnSet;
  onHeld?: OnHeld;
  models: ModelSource;
  isHidden?: boolean;
}) {
  const [result, setResult] = useState<SaveResult>();
  const [saved, setSaved] = useState<Value | undefined>((field.value ?? undefined) as Value | undefined);
  // The value on its way to the engine. The control shows it until the answer: then it is the saved value, or gone.
  const [sending, setSending] = useState<Value>();
  const lastSend = useRef(0);
  const [answers, setAnswers] = useState(0);
  // What a text or number field holds once it is edited; null is a number's text that is not read yet.
  const [draft, setDraft] = useState<Value | null>();
  const [entryError, setEntryError] = useState(false);
  const failed = result?.failed ?? false;
  const holds = fieldHolds(field, { draft, saved, saving: sending !== undefined, failed, entryError });
  useEffect(() => onHeld?.(field.key, holds), [field.key, holds, onHeld]);

  // The line under the control is about the last answer. It gives way to an entry error, and "Saved." to a value that
  // is not saved: one on its way, or one typed while the answer was. A refusal stays while it is corrected.
  const isUnsaved =
    sending !== undefined || draft === null || (draft !== undefined && valueToSave(field, draft, saved) !== undefined);
  const line = entryError || (!failed && isUnsaved) ? undefined : result?.text;

  // The settings were read again: the row takes the value the engine holds, and keeps what is typed and not saved, a
  // space at its end included, since the next word may follow.
  const [reading, setReading] = useState(field);
  if (field !== reading) {
    setReading(field);
    setSaved((field.value ?? undefined) as Value | undefined);
    setResult(resultOnceRead(result, field));
    if (draft === saved) setDraft(undefined);
  }

  const change = async (next: Value | null) => {
    const value = valueToSave(field, next, sending ?? saved);
    if (value === undefined) {
      // Back at the saved value: the refusal was about a value that is no longer in the field.
      setResult((last) => (last?.failed ? undefined : last));
      return;
    }
    const send = ++lastSend.current;
    setSending(value);
    const { error, note } = (await onSet(field.key, value)) ?? {};
    if (!error) setSaved(value);
    // A later change is on its way, and its answer says how the setting ended up.
    if (send !== lastSend.current) return;
    setSending(undefined);
    setAnswers((n) => n + 1);
    setResult({ text: error ?? savedText(field, note), failed: error !== undefined, value });
  };
  return (
    <div className="field-row field-block" hidden={isHidden}>
      <FieldControl
        field={field}
        value={sending ?? saved}
        isEdited={draft !== undefined}
        change={(next) => void change(next)}
        onDraft={setDraft}
        onEntryError={setEntryError}
        models={models}
      />
      {!field.editable && <Badge variant="neutral" label={READ_ONLY_TEXT} />}
      <ResultLine text={line} nth={answers} />
    </div>
  );
}

/** The theme choices the Appearance selector offers; the value is what useThemeChoice returns. */
export const THEME_OPTIONS: { value: ThemeChoice; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** Applies a Theme selector choice; null (a cleared selector) or a value that is no theme changes nothing. */
export function chooseTheme(value: string | null): void {
  const theme = THEME_OPTIONS.find((o) => o.value === value);
  if (theme) setTheme(theme.value);
}

/** Where a choice with no config key is kept, in the words of the program showing it: the app, or a browser. */
const keptIn = (inApp: boolean) => (inApp ? 'Kept in this app' : 'Kept in this browser');

/** What a search reads of the Theme selector. It has no config key: the page keeps the choice in its own storage. */
export const themeSetting = (inApp: boolean): Searchable => ({
  label: 'Theme',
  key: '',
  help: `System follows this device's light or dark setting. ${keptIn(inApp)}; the terminal has its own setting, ui.background.`,
});

/** The Theme selector, showing the choice `theme`; a choice is stored by the page. */
export function ThemeSelector({ theme, setting }: { theme: ThemeChoice; setting: Searchable }): ReactNode {
  return (
    <Selector
      label={setting.label}
      description={setting.help}
      options={THEME_OPTIONS}
      variant="secondary"
      controlClassName="field-select"
      value={theme}
      onChange={chooseTheme}
    />
  );
}

/** The selector of the theme drawn in light, and the one in dark: a name, and a swatch of its colours. */
const THEME_NAME_OPTIONS = { light: themeOptions('light', LIGHT_THEMES), dark: themeOptions('dark', DARK_THEMES) };

function themeOptions(scheme: Scheme, themes: readonly { name: ThemeName; label: string }[]) {
  return themes.map(({ name, label }) => ({
    value: name as string,
    label,
    icon: <ThemeSwatch scheme={scheme} name={name} />,
  }));
}

/** Applies a choice of the light or the dark theme; null or a name that is not one of its themes changes nothing. */
export function chooseThemeName(scheme: Scheme, value: string | null): void {
  const name = asThemeName(scheme, value);
  if (name) setThemeName(scheme, name);
}

/** What a search reads of the two theme selectors, their themes' names among it. */
export const themeNameSetting = (scheme: Scheme): Searchable => ({
  label: scheme === 'light' ? 'Light theme' : 'Dark theme',
  key: '',
  help: `The colours used when Quail is ${scheme}.`,
  keywords: [...THEME_NAME_OPTIONS[scheme].map((o) => o.label), 'colours colors'].join(' '),
});

/** The light or the dark theme's selector, showing the one chosen; a choice is stored by the page. */
export function ThemeNameSelector({ scheme, name }: { scheme: Scheme; name: ThemeName }): ReactNode {
  const { label, help } = themeNameSetting(scheme);
  return (
    <Selector
      label={label}
      description={help}
      options={THEME_NAME_OPTIONS[scheme]}
      variant="secondary"
      controlClassName="field-select"
      value={name}
      onChange={(value: string | null) => chooseThemeName(scheme, value)}
    />
  );
}

/** What a search reads of the Home background switch. It has no config key: the page keeps the choice, as the theme. */
export const homeBackgroundSetting = (inApp: boolean): Searchable => ({
  label: 'Home background',
  key: '',
  help: `An animated meadow behind the new conversation page. ${keptIn(inApp)}.`,
});

/** The Home background switch, showing `on`; a change is stored by the page. */
export function HomeBackgroundSwitch({ on, setting }: { on: boolean; setting: Searchable }): ReactNode {
  return (
    <Switch
      label={setting.label}
      description={setting.help}
      size="sm"
      value={on}
      onChange={(checked) => setHomeBackground(checked)}
    />
  );
}

/**
 * What a search reads of the Read answers aloud switch. It has no config key: the choice is kept on this device, which
 * its name says because the terminal's own switch is under the same heading.
 */
export const readAloudSetting = (inApp: boolean): Searchable => ({
  label: 'Read answers aloud on this device',
  key: '',
  help: `Quail speaks each finished answer on this device, even outside Talk. ${keptIn(inApp)}; the terminal's voice.speak is its own.`,
});

/** The Read answers aloud switch, showing `on`; a change is stored on this device. */
export function ReadAloudSwitch({ on, setting }: { on: boolean; setting: Searchable }): ReactNode {
  return (
    <Switch
      label={setting.label}
      description={setting.help}
      size="sm"
      value={on}
      onChange={(checked) => setReadAloud(checked)}
    />
  );
}

/** What a search reads of the switch for the progress phrases in Talk, which is kept on this device too. */
export const talkProgressSetting = (inApp: boolean): Searchable => ({
  label: 'Say what quail is doing in Talk',
  key: '',
  help: `Quail says a few words while it works on an answer, such as "I'm searching the web." Escape silences them for that answer. ${keptIn(inApp)}.`,
});

/** The switch for the progress phrases in Talk, showing `on`; a change is stored on this device. */
export function TalkProgressSwitch({ on, setting }: { on: boolean; setting: Searchable }): ReactNode {
  return (
    <Switch
      label={setting.label}
      description={setting.help}
      size="sm"
      value={on}
      onChange={(checked) => setTalkProgress(checked)}
    />
  );
}

interface Devices {
  passkeys: { id: string; device: string; created: number; lastUsed: number | null }[];
  devices: { device: string; sessions: number; tokens: number; current: boolean }[];
}

/** Calls an /auth route the page owns; a failure throws the server's sentence. */
async function auth(path: string, body?: object): Promise<Record<string, unknown>> {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const reply = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(reply.error ?? `The server answered ${res.status}.`));
  return reply;
}

/** A passkey or a signed-in `device`, with the button that revokes it; the button waits for the server. */
function RevokeRow({
  device,
  label,
  action,
  onRevoke,
}: {
  device: string;
  label: ReactNode;
  action: string;
  onRevoke: () => Promise<void>;
}) {
  const [revoking, run] = usePending();
  const shown = revoking ? `${action}…` : action;
  return (
    <ListItem
      label={<span className="row-title">{label}</span>}
      endContent={
        <span className="row-actions">
          <Button
            variant="destructive"
            label={shown}
            aria-label={rowAction(shown, device)}
            isDisabled={revoking}
            onClick={() => void run(onRevoke)}
          />
        </span>
      }
    />
  );
}

/**
 * The passkeys and signed-in devices of a quail web server, each with revoke, as the page's last two sections. Not
 * shown in the app, which has neither. `devices` is one read that both sections show.
 */
function deviceSections(devices: Loaded<Devices | undefined>, onError: (message: string) => void): PageSection[] {
  const revoke = (body: object) =>
    auth('/auth/revoke', body)
      .then(devices.reload)
      .catch((e: Error) => onError(e.message));
  // Several passkeys can have the same name, such as the one a passkey gets when nobody names it.
  const passkeys = rowSubjects(
    (devices.data?.passkeys ?? []).map((p) => ({ name: p.device, more: `added ${shortDate(p.created)}` })),
  );
  return [
    {
      title: 'Passkeys',
      items: [],
      keywords: 'passkey enroll add remove a device sign in login',
      body: () => (
        <>
          <LoadError what="passkeys and devices" error={devices.error} onRetry={devices.reload} next={searchBox} />
          {!devices.data && !devices.error && <Loading text="Loading passkeys and devices…" />}
          {devices.data && (
            <List hasDividers>
              {devices.data.passkeys.map((p, i) => (
                <RevokeRow
                  key={p.id}
                  device={passkeys[i]}
                  label={
                    <>
                      {p.device} <Text type="supporting">added {shortDate(p.created)}</Text>
                    </>
                  }
                  action="Remove"
                  onRevoke={() => revoke({ passkey: p.id })}
                />
              ))}
            </List>
          )}
          <Text type="supporting">
            To add a device, run quail web enroll on the server and open the link it prints.
          </Text>
        </>
      ),
    },
    {
      title: 'Signed-in devices',
      items: [],
      keywords: 'sign out log out signed in sessions browsers revoke',
      body: () =>
        devices.data && (
          <List hasDividers>
            {devices.data.devices.map((d) => (
              <RevokeRow
                key={d.device}
                device={d.device}
                label={
                  <>
                    {d.device} {d.current && <Badge variant="neutral" label="This device" />}
                  </>
                }
                action="Sign out"
                onRevoke={() => revoke({ device: d.device })}
              />
            ))}
          </List>
        ),
    },
  ];
}

/**
 * Why the engine section shows the engine's output: the supervisor gave up on it, or it exited unexpectedly since the
 * app started and came back. The engine-stopped notification sends the owner here in both cases. Undefined when the
 * engine has run without a stop.
 */
export function engineStopText(info: Pick<EngineInfo, 'failure' | 'lastExit'>): string | undefined {
  if (info.failure) return info.failure;
  if (!info.lastExit) return undefined;
  // The reader's own clock, as the transcript writes a time.
  const when = new Date(info.lastExit.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return [
    `The engine stopped unexpectedly at ${when} (exit code ${info.lastExit.code}), and Quail restarted it.`,
    'Its last output is below, and in ~/Library/Logs/Quail/engine.log.',
  ].join(' ');
}

/**
 * Whether the Engine section stays open whatever fold was remembered: while it shows why the engine stopped (the
 * engine-stopped notification opens Settings for exactly that output), and while its details could not be read, so
 * the reason and Retry are in sight.
 */
export function enginePinnedOpen(engine: { data?: Pick<EngineInfo, 'failure' | 'lastExit'>; error?: string }): boolean {
  return engine.error !== undefined || (engine.data !== undefined && engineStopText(engine.data) !== undefined);
}

/**
 * What the app says about its engine, under the Engine heading: the app's version, where config.toml is with a way
 * into it and when an edit there applies, and the engine's last output whenever it stopped unexpectedly.
 */
export function EngineSection({ info, onOpenConfig }: { info?: EngineInfo; onOpenConfig: () => void }): ReactNode {
  const stopped = info && engineStopText(info);
  return (
    <>
      {info && <Text type="supporting">Quail {info.appVersion}</Text>}
      <div className="field-row field-block">
        <Button variant="secondary" label="Open config.toml" onClick={onOpenConfig} />
        {info && <Text type="supporting">{info.configPath}</Text>}
        <Text type="supporting">
          What you change in the file, such as a model provider under [providers], applies when Quail restarts.
        </Text>
      </div>
      {stopped && (
        <>
          <Text>{stopped}</Text>
          <pre className="approval-preview">
            <code>{info.log}</code>
          </pre>
        </>
      )}
    </>
  );
}

/** The bridge calls the Keys section needs. The app has them; a page without them has no Keys section. */
export type KeysBridge = Required<Pick<DesktopBridge, 'keys' | 'setKey' | 'removeKey'>>;

/** The bridge's key calls, when it has all three. */
export function keysBridge(desktop: Partial<DesktopBridge> | undefined): KeysBridge | undefined {
  const { keys, setKey, removeKey } = desktop ?? {};
  return keys && setKey && removeKey ? { keys, setKey, removeKey } : undefined;
}

/** How each key's source reads in its row. */
export const KEY_SOURCE_TEXT: Record<KeySource, string> = {
  keychain: 'Stored in Keychain',
  shell: 'From your shell',
  none: 'Not set',
  unreadable: "Unreadable: the Keychain can't decrypt it. Set it again.",
};

/** A key's row can be removed when the Keychain holds an entry for it, readable or not. */
const keyRemovable = (source: KeySource) => source === 'keychain' || source === 'unreadable';

/** What a Set or Remove says in its row: the outcome in a sentence, and whether it failed. */
export interface KeyResult {
  text: string;
  failed: boolean;
}

/**
 * Runs a Set or Remove and says how it went. A refusal is the main process's sentence; a call that throws (the main
 * process refused the page) says so too, so nothing fails without a word.
 */
export async function keyResult(
  action: 'set' | 'remove',
  name: string,
  call: () => Promise<KeySaved>,
): Promise<KeyResult> {
  let saved: KeySaved;
  try {
    saved = await call();
  } catch (e) {
    saved = { ok: false, error: `Quail couldn't change ${name}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!saved.ok) return { text: saved.error, failed: true };
  const text =
    action === 'set'
      ? `${name} is stored in your Keychain. Quail uses it from now on.`
      : `${name} is removed from your Keychain. If your shell exports it, Quail uses that value now.`;
  return { text, failed: false };
}

/** A key's Remove button. It goes with the key it removed, and gives the focus it held to Set beside it. */
function RemoveKey({
  name,
  removing,
  onRemove,
  setButton,
}: {
  /** The key's name, for the button's accessible name. */
  name: string;
  removing: boolean;
  onRemove: () => void;
  setButton: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, () => setButton.current);
  return (
    <Button
      ref={button}
      variant="destructive"
      label={removing ? 'Removing…' : 'Remove'}
      aria-label={rowAction(removing ? 'Removing…' : 'Remove', name)}
      isDisabled={removing}
      onClick={onRemove}
    />
  );
}

/**
 * One key: its name, where its value comes from, Set and (when the Keychain holds it) Remove. Set opens a password
 * field under the row; what was typed goes to the Keychain and is cleared, and nothing is ever read back. `start`
 * opens the row in a state, for a static render.
 */
export function KeyRow({
  status,
  bridge,
  onChanged,
  start = {},
}: {
  status: KeyStatus;
  bridge: Pick<KeysBridge, 'setKey' | 'removeKey'>;
  onChanged: () => void;
  start?: { editing?: boolean; result?: KeyResult };
}): ReactNode {
  const [editing, setEditing] = useState(start.editing ?? false);
  const [value, setValue] = useState('');
  const [result, setResult] = useState<KeyResult | undefined>(start.result);
  const [answers, setAnswers] = useState(0);
  const [saving, runSave] = usePending();
  const [removing, runRemove] = usePending();
  const setButton = useRef<HTMLButtonElement>(null);
  const { typedSince, sent, reset } = useTypedSince(value);
  /** Says how a change went, then `done` when it worked. A second press, which did nothing, has no result. */
  const finish = (r: KeyResult | undefined, done?: () => void) => {
    if (!r) return;
    setAnswers((n) => n + 1);
    setResult(r);
    if (r.failed) return;
    done?.();
    onChanged();
  };
  const close = () => {
    setValue('');
    setEditing(false);
  };
  const save = () => {
    const closeUnlessTyped = sent();
    void runSave(() => keyResult('set', status.name, () => bridge.setKey(status.name, value))).then((r) =>
      finish(r, () => closeUnlessTyped(close)),
    );
  };
  // The field may have been opened since the press, so what is in it stays.
  const remove = () =>
    void runRemove(() => keyResult('remove', status.name, () => bridge.removeKey(status.name))).then((r) => finish(r));
  return (
    <>
      <ListItem
        label={<span className="row-title">{status.name}</span>}
        description={
          <>
            <Text type="supporting">{KEY_SOURCE_TEXT[status.source]}</Text>
            <ResultLine text={typedSince && value ? TYPED_SINCE_TEXT : result?.text} nth={answers} />
          </>
        }
        endContent={
          !editing && (
            <span className="row-actions">
              <Button
                ref={setButton}
                variant="ghost"
                label="Set"
                aria-label={rowAction('Set', status.name)}
                onClick={() => {
                  setResult(undefined);
                  reset();
                  setEditing(true);
                }}
              />
              {keyRemovable(status.source) && (
                <RemoveKey name={status.name} removing={removing} onRemove={remove} setButton={setButton} />
              )}
            </span>
          )
        }
      />
      {editing && (
        <li className="fact-more">
          <RowForm opener={setButton} onSave={() => value.trim() && !saving && save()} onCancel={close}>
            <TextInput
              type="password"
              label={`New value for ${status.name}`}
              value={value}
              onChange={setValue}
              autoComplete="off"
              hasSpellCheck={false}
              hasAutoFocus
            />
            <div className="row-actions">
              <Button variant="ghost" label="Cancel" onClick={close} />
              <Button
                type="submit"
                variant="primary"
                label={saving ? 'Saving…' : 'Save'}
                isDisabled={!value.trim() || saving}
              />
            </div>
          </RowForm>
        </li>
      )}
    </>
  );
}

/**
 * The app's Keys section: every key variable quail reads, where its value comes from, and Set and Remove. A key set
 * here is stored in the Keychain and reaches the engine at once; one stored here wins over the shell's.
 */
export function KeysSection({ bridge }: { bridge: KeysBridge }): ReactNode {
  const keys = useLoad(() => bridge.keys(), []);
  return (
    <>
      <Text type="supporting">
        Keys set here are stored in your Keychain and reach Quail at once, without a restart. A key stored here wins
        over one your shell exports.
      </Text>
      <LoadError what="keys" error={keys.error} onRetry={keys.reload} />
      {!keys.data && !keys.error && <Loading text="Loading keys…" />}
      {keys.data && (
        <List hasDividers>
          {keys.data.map((k) => (
            <KeyRow key={k.name} status={k} bridge={bridge} onChanged={keys.reload} />
          ))}
        </List>
      )}
    </>
  );
}

/** The Keys section as a page section, searchable by what it is for and by the key names it lists. */
export function keysPageSection(bridge: KeysBridge): PageSection {
  return {
    title: 'Keys',
    items: [],
    keywords: 'api key keys token secret keychain password openrouter nvidia nous brave firecrawl tinyfish ollama',
    body: () => <KeysSection bridge={bridge} />,
  };
}

/**
 * The settings page: Appearance, the config fields, then the passkeys and signed-in devices with revoke (the app
 * shows its Keys, its scheduled questions and its engine instead), with a search box and a list of the sections.
 * `startQuery` is what the search box starts with, and `section` names a section to open the page at.
 */
export function SettingsPage({
  request,
  connection,
  desktop,
  startQuery,
  section,
  voice = false,
}: {
  request: Request;
  /** Says when the connection is back, for the settings, and a device list that failed, to be read again. */
  connection?: Pick<Connection, 'onState'>;
  desktop?: Pick<DesktopBridge, 'openSettingsFile' | 'engineInfo' | 'keys' | 'setKey' | 'removeKey'>;
  startQuery?: string;
  section?: string;
  /** The engine offers voice: the Voice section, with this device's switches, shows. */
  voice?: boolean;
}): ReactNode {
  const [error, setError] = useState<string>();
  const theme = useThemeChoice();
  const themes = useThemePair();
  const homeBackground = useHomeBackground();
  const readAloud = useReadAloud();
  const talkProgress = useTalkProgress();
  const fields = useLoad(async () => (await request('config.fields', {})).fields, []);
  // An answer lost with the connection may have been to a save that was made.
  useBackOnline(connection, fields.reload);
  const engine = useLoad(async () => (desktop ? await desktop.engineInfo() : undefined), []);
  // Only the app has them: the engine refuses a browser that asks.
  const schedules = useLoad(async () => (desktop ? await request('schedules.list', {}) : undefined), []);
  useBackOnline(connection, schedules.reload);
  // The app has no passkeys or signed-in devices, so it asks /auth for nothing.
  const devices = useLoad(
    async () => (desktop ? undefined : ((await auth('/auth/devices')) as unknown as Devices)),
    [],
  );
  // That list is a plain fetch, which fails at once while the server is away where a request would wait for it. So one
  // that failed is read again when the connection is back, also on a page opened offline, which useBackOnline leaves.
  const devicesFailed = useRef(false);
  devicesFailed.current = devices.error !== undefined;
  useEffect(
    () => connection?.onState((state) => state === 'ready' && devicesFailed.current && devices.reload()),
    [connection, devices.reload],
  );
  // The model settings name their models from the list, read as the page opens and again as a picker opens.
  const [pickingModel, setPickingModel] = useState(false);
  const models = useModels(request, { open: pickingModel, eager: true });
  const onSet = (key: string, value: string | number | boolean) =>
    request('config.set', { key, value }).then(
      // A model, provider or local-server setting changes a mode's model or which models there are, so the list is
      // read again; the one on screen stays until the new one arrives, so the model buttons do not blink.
      ({ note }) => {
        if (changesModelList(key)) models.refresh();
        return { note };
      },
      (e: Error) => ({ error: e.message }),
    );
  const inApp = desktop !== undefined;
  const themeItem = themeSetting(inApp);
  const [lightItem, darkItem] = [themeNameSetting('light'), themeNameSetting('dark')];
  const homeBackgroundItem = homeBackgroundSetting(inApp);
  const readAloudItem = readAloudSetting(inApp);
  const talkProgressItem = talkProgressSetting(inApp);
  const appearance: PageSection = {
    title: 'Appearance',
    items: [themeItem, lightItem, darkItem, homeBackgroundItem],
    body: (matches) => (
      <>
        <div className="field-row field-block" hidden={!matches(themeItem)}>
          <ThemeSelector theme={theme} setting={themeItem} />
        </div>
        <div className="field-row field-block" hidden={!matches(lightItem)}>
          <ThemeNameSelector scheme="light" name={themes.light} />
        </div>
        <div className="field-row field-block" hidden={!matches(darkItem)}>
          <ThemeNameSelector scheme="dark" name={themes.dark} />
        </div>
        <div className="field-row field-block" hidden={!matches(homeBackgroundItem)}>
          <HomeBackgroundSwitch on={homeBackground} setting={homeBackgroundItem} />
        </div>
      </>
    ),
  };
  const voiceSection: PageSection = {
    title: 'Voice',
    items: [readAloudItem, talkProgressItem],
    keywords: 'speech speak read aloud talk microphone',
    body: (matches) => (
      <>
        <div className="field-row field-block" hidden={!matches(readAloudItem)}>
          <ReadAloudSwitch on={readAloud} setting={readAloudItem} />
        </div>
        <div className="field-row field-block" hidden={!matches(talkProgressItem)}>
          <TalkProgressSwitch on={talkProgress} setting={talkProgressItem} />
        </div>
      </>
    ),
  };
  const keys = keysBridge(desktop);
  const engineSection: PageSection | undefined = desktop && {
    title: ENGINE_SECTION,
    items: [],
    keywords: 'app version config.toml open log output crash stopped exit restart',
    isPinnedOpen: enginePinnedOpen(engine),
    body: () => (
      <>
        <LoadError what="engine details" error={engine.error} onRetry={engine.reload} next={searchBox} />
        <EngineSection info={engine.data} onOpenConfig={desktop.openSettingsFile} />
      </>
    ),
  };
  const appSections = [
    ...(keys ? [keysPageSection(keys)] : []),
    // Null from a computer that can't run any.
    ...(schedules.data?.schedules === null ? [] : [schedulesPageSection(request, schedules)]),
  ];
  return (
    <Page title="Settings" width="wide">
      <ErrorLine text={error} onDismiss={() => setError(undefined)} next={searchBox} />
      <SettingsView
        fields={fields.data ?? []}
        onSet={onSet}
        startQuery={startQuery}
        // Not before the settings are there: they come in above the section and would push it out of view. The log
        // doesn't wait for them, because an engine that can't start never sends them.
        openAt={fields.data || fields.error || section === ENGINE_SECTION ? section : undefined}
        models={{ loaded: models, onOpenChange: setPickingModel }}
        before={voice ? [appearance, voiceSection] : [appearance]}
        after={engineSection ? [...appSections, engineSection] : deviceSections(devices, setError)}
        notice={
          <>
            <LoadError what="settings" error={fields.error} onRetry={fields.reload} next={searchBox} />
            {!fields.data && !fields.error && <Loading text="Loading settings…" />}
          </>
        }
      />
      <StartRoom />
    </Page>
  );
}
