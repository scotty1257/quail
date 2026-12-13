import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { List, ListItem } from '@astryxdesign/core/List';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBridge, EngineInfo } from '../desktop';
import { forgetModels } from '../modelpicker';
import {
  currentSection,
  fieldSections,
  NO_MATCH_TEXT,
  type PickedSection,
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
} from '../settingspage';
import type { FieldWithValue } from '../shapes';
import { disclosure, useCollapsible } from '../sidebar';
import { setTheme, type ThemeChoice, useThemeChoice } from '../theme';
import { ErrorLine, LoadError, type Loaded, Loading, Page, type Request, shortDate, useLoad, usePending } from './page';

export type { FieldWithValue } from '../shapes';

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
}

/** The config fields as page sections, one per section name, each field with its control. */
function fieldPageSections(
  fields: FieldWithValue[],
  onSet: (key: string, value: Value) => Promise<string | undefined>,
): PageSection[] {
  return fieldSections(fields).map((section) => ({
    ...section,
    body: (matches) => section.items.map((f) => <Field key={f.key} field={f} onSet={onSet} isHidden={!matches(f)} />),
  }));
}

/**
 * The settings, generated from config.fields with the labels and help /settings shows, grouped by section. A
 * machine-only key (auto-approval, the sandbox, what the server runs) is shown read-only: it is changed in config.toml
 * on the machine, never from a browser. `onSet` resolves to an error sentence, or undefined when saved. `before` and
 * `after` are the page's sections that are not config fields; `startQuery` is what the search box starts with.
 */
export function SettingsView({
  fields,
  onSet,
  layout,
  startQuery = '',
  before = [],
  after = [],
  notice,
}: {
  fields: FieldWithValue[];
  onSet: (key: string, value: Value) => Promise<string | undefined>;
  layout?: SettingsLayout;
  startQuery?: string;
  before?: PageSection[];
  after?: PageSection[];
  /** A line above the sections: the settings are loading, or could not be read. */
  notice?: ReactNode;
}): ReactNode {
  const [query, setQuery] = useState(startQuery);
  const measured = useSettingsLayout();
  return (
    <SettingsSections
      sections={[...before, ...fieldPageSections(fields, onSet), ...after]}
      query={query}
      onQuery={setQuery}
      layout={layout ?? measured}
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
    // The reading line is a quarter of the way down: a heading that has come that far up is the section being read.
    const line = scroller.getBoundingClientRect().top + scroller.clientHeight / 4;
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
 * folding it then lasts for that search alone. A section the search leaves out is hidden whole.
 */
function Section({
  title,
  query,
  isHidden,
  children,
}: {
  title: string;
  query: string;
  isHidden: boolean;
  children: ReactNode;
}) {
  const id = sectionId(title);
  const bodyId = `${id}-body`;
  const remembered = useCollapsible(sectionPart(title));
  // The search this section was folded during; another search, or none, opens it again.
  const [foldedAt, setFoldedAt] = useState<string>();
  const searching = searchWords(query).length > 0;
  const isOpen = sectionOpen({
    collapsed: remembered.isCollapsed,
    searching,
    foldedInSearch: foldedAt === query,
  });
  const fold = searching
    ? { isCollapsed: !isOpen, onCollapsedChange: (collapsed: boolean) => setFoldedAt(collapsed ? query : undefined) }
    : remembered;
  const Chevron = isOpen ? ChevronDown : ChevronRight;
  return (
    <section id={id} className="settings-section" hidden={isHidden}>
      <Heading level={2}>
        <button type="button" className="settings-fold" {...disclosure(fold, bodyId)}>
          {title}
          <Chevron className="settings-chevron" aria-hidden />
        </button>
      </Heading>
      <div id={bodyId} className="settings-body" hidden={!isOpen}>
        {children}
      </div>
    </section>
  );
}

/**
 * The settings page's body: the search box and the section list (a sidebar that stays in view on a wide window, a
 * selector on a narrow one), then every section. The search hides what it does not match and says so when that is
 * everything.
 */
export function SettingsSections({
  sections,
  query,
  onQuery,
  layout,
  notice,
}: {
  sections: PageSection[];
  query: string;
  onQuery: (query: string) => void;
  layout: SettingsLayout;
  notice?: ReactNode;
}): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  const shown = sectionsToShow<Searchable>(sections, query);
  const links = sectionLinks(shown);
  const [current, goTo] = useSectionInView(
    links.map((l) => l.id),
    root,
  );
  return (
    <div ref={root} className={`settings settings-${layout}`}>
      <div className="settings-tools">
        <TextInput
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
            <SectionNav links={links} current={current} onGo={goTo} />
          ) : (
            <Selector
              label="Section"
              isLabelHidden
              options={sectionOptions(shown)}
              value={current ?? links[0].id}
              onChange={(id) => {
                if (id !== null) goTo(id);
              }}
            />
          ))}
      </div>
      <div className="settings-form">
        {notice}
        {sections.map((section) => {
          const match = shown.find((s) => s.title === section.title);
          return (
            <Section key={section.title} title={section.title} query={query} isHidden={!match}>
              {section.body((item) => match?.items.includes(item) ?? false)}
            </Section>
          );
        })}
        {shown.length === 0 && (
          <div className="settings-empty" role="status">
            <Text type="supporting">{NO_MATCH_TEXT}</Text>
            <Button variant="ghost" size="sm" label="Clear search" onClick={() => onQuery('')} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * What to send to config.set when a field changes, or undefined for nothing: the same key and value the page sent
 * before it used Astryx fields. Text saves only when it differs from the last saved value; a number is clamped to the
 * field's own min and max (the bounds the server checks) and never NaN; a switch sends its boolean; a choice its string.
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
  return next === String(saved ?? '') ? undefined : next;
}

/** The sentence under a number field whose text could not be read as a number; undefined when it was fine. */
export function numberEntryMessage(error: { kind: string } | null): string | undefined {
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

/** The one-line control for a field's kind; every change goes to `change`. A machine-only field is disabled. */
function FieldControl({ field, change }: { field: FieldWithValue; change: (next: Value | null) => void }) {
  const disabled = !field.editable;
  const [text, setText] = useState(field.value === undefined || field.value === null ? '' : String(field.value));
  const [flag, setFlag] = useState(field.value === true);
  const [choice, setChoice] = useState(String(field.value ?? ''));
  const [number, setNumber] = useState(typeof field.value === 'number' ? field.value : null);
  // The latest value the number field reports, read by the commit that follows it in the same event.
  const numberRef = useRef(number);
  const [entryError, setEntryError] = useState<string>();
  if (field.kind === 'bool') {
    return (
      <Switch
        label={field.label}
        description={field.help}
        size="sm"
        value={flag}
        isDisabled={disabled}
        onChange={(checked) => {
          setFlag(checked);
          change(checked);
        }}
      />
    );
  }
  if (field.kind === 'choice') {
    return (
      <Selector
        label={field.label}
        description={field.help}
        options={(field.choices ?? []).map((c) => ({ value: c, label: c }))}
        controlClassName="field-select"
        value={choice}
        isDisabled={disabled}
        onChange={(value) => {
          if (value === null) return;
          setChoice(value);
          change(value);
        }}
      />
    );
  }
  if (field.kind === 'number') {
    return (
      <NumberInput
        label={field.label}
        description={field.help}
        value={number}
        min={field.min}
        max={field.max}
        controlClassName="field-number"
        isDisabled={disabled}
        entryErrorBehavior="blur-or-enter"
        status={entryError ? { type: 'error', message: entryError } : undefined}
        onEntryErrorChange={(error) => setEntryError(numberEntryMessage(error))}
        onKeyDown={(e) => setEntryError((current) => entryErrorAfterKey(current, e.key))}
        // Astryx calls onChange for every arrow-key, wheel or stepper step, but main saved on commit (blur or Enter), so
        // a run of steps is one save and one "Saved." rather than a write per step.
        onChange={(value) => {
          setEntryError(undefined);
          setNumber(value);
          numberRef.current = value;
        }}
        onBlur={() => change(numberRef.current)}
        onEnter={() => change(numberRef.current)}
      />
    );
  }
  return (
    <TextInput
      label={field.label}
      description={field.help}
      value={text}
      isDisabled={disabled}
      onChange={setText}
      onBlur={() => change(text)}
    />
  );
}

/** A setting's row. `isHidden` takes it out of sight (a search that does not match it) with its state kept. */
function Field({
  field,
  onSet,
  isHidden = false,
}: {
  field: FieldWithValue;
  onSet: (k: string, v: Value) => Promise<string | undefined>;
  isHidden?: boolean;
}) {
  const [result, setResult] = useState<string>();
  const [saved, setSaved] = useState<Value | undefined>((field.value ?? undefined) as Value | undefined);
  const change = async (next: Value | null) => {
    const value = valueToSave(field, next, saved);
    if (value === undefined) return;
    const error = await onSet(field.key, value);
    if (!error) setSaved(value);
    setResult(error ?? (field.applies === 'restart' ? 'Saved. It applies when Quail restarts.' : 'Saved.'));
  };
  return (
    <div className="field-row field-block" hidden={isHidden}>
      <FieldControl field={field} change={(next) => void change(next)} />
      {!field.editable && <Badge variant="neutral" label="Set in config.toml on the machine" />}
      {result && (
        <Text type="supporting" role="status">
          {result}
        </Text>
      )}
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

/** What a search reads of the Theme selector. It has no config key: the choice is kept in this browser. */
export const THEME_SETTING: Searchable = {
  label: 'Theme',
  key: '',
  help: "System follows this device's light or dark setting. Kept in this browser; the terminal has its own setting, ui.background.",
};

/** The Theme selector, showing the choice `theme`; a choice is stored in this browser. */
export function ThemeSelector({ theme }: { theme: ThemeChoice }): ReactNode {
  return (
    <Selector
      label={THEME_SETTING.label}
      description={THEME_SETTING.help}
      options={THEME_OPTIONS}
      controlClassName="field-select"
      value={theme}
      onChange={chooseTheme}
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

/** A passkey or a signed-in device, with the button that revokes it; the button waits for the server. */
function RevokeRow({ label, action, onRevoke }: { label: ReactNode; action: string; onRevoke: () => Promise<void> }) {
  const [revoking, run] = usePending();
  return (
    <ListItem
      label={<span className="row-title">{label}</span>}
      endContent={
        <span className="row-actions">
          <Button
            variant="destructive"
            label={revoking ? `${action}…` : action}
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
  return [
    {
      title: 'Passkeys',
      items: [],
      body: () => (
        <>
          <LoadError what="passkeys and devices" error={devices.error} onRetry={devices.reload} />
          {!devices.data && !devices.error && <Loading text="Loading passkeys and devices…" />}
          {devices.data && (
            <List hasDividers>
              {devices.data.passkeys.map((p) => (
                <RevokeRow
                  key={p.id}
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
      body: () =>
        devices.data && (
          <List hasDividers>
            {devices.data.devices.map((d) => (
              <RevokeRow
                key={d.device}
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
  const when = new Date(info.lastExit.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  return [
    `The engine stopped unexpectedly at ${when} (exit code ${info.lastExit.code}), and Quail restarted it.`,
    'Its last output is below, and in ~/Library/Logs/Quail/engine.log.',
  ].join(' ');
}

/**
 * What the app says about its engine, under the Engine heading: the app's version, where config.toml is with a way
 * into it, and the engine's last output whenever it stopped unexpectedly.
 */
export function EngineSection({ info, onOpenConfig }: { info?: EngineInfo; onOpenConfig: () => void }): ReactNode {
  const stopped = info && engineStopText(info);
  return (
    <>
      {info && <Text type="supporting">Quail {info.appVersion}</Text>}
      <div className="field-row field-block">
        <Button variant="secondary" label="Open config.toml" onClick={onOpenConfig} />
        {info && <Text type="supporting">{info.configPath}</Text>}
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

/**
 * The settings page: Appearance, the config fields, then the passkeys and signed-in devices with revoke (the app
 * shows its engine instead), with a search box and a list of the sections. `startQuery` is what the search box
 * starts with.
 */
export function SettingsPage({
  request,
  desktop,
  startQuery,
}: {
  request: Request;
  desktop?: Pick<DesktopBridge, 'openSettingsFile' | 'engineInfo'>;
  startQuery?: string;
}): ReactNode {
  const [error, setError] = useState<string>();
  const theme = useThemeChoice();
  const fields = useLoad(async () => (await request('config.fields', {})).fields as FieldWithValue[], []);
  const engine = useLoad(async () => (desktop ? await desktop.engineInfo() : undefined), []);
  // The app has no passkeys or signed-in devices, so it asks /auth for nothing.
  const devices = useLoad(
    async () => (desktop ? undefined : ((await auth('/auth/devices')) as unknown as Devices)),
    [],
  );
  const onSet = (key: string, value: string | number | boolean) =>
    request('config.set', { key, value }).then(
      // A setting can change a mode's model or which providers answer, so the remembered model list is read again.
      () => {
        forgetModels();
        return undefined;
      },
      (e: Error) => e.message,
    );
  const appearance: PageSection = {
    title: 'Appearance',
    items: [THEME_SETTING],
    body: () => (
      <div className="field-row field-block">
        <ThemeSelector theme={theme} />
      </div>
    ),
  };
  const engineSection: PageSection | undefined = desktop && {
    title: 'Engine',
    items: [],
    body: () => (
      <>
        <LoadError what="engine details" error={engine.error} onRetry={engine.reload} />
        <EngineSection info={engine.data} onOpenConfig={desktop.openSettingsFile} />
      </>
    ),
  };
  return (
    <Page title="Settings" width="wide">
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <SettingsView
        fields={fields.data ?? []}
        onSet={onSet}
        startQuery={startQuery}
        before={[appearance]}
        after={engineSection ? [engineSection] : deviceSections(devices, setError)}
        notice={
          <>
            <LoadError what="settings" error={fields.error} onRetry={fields.reload} />
            {!fields.data && !fields.error && <Loading text="Loading settings…" />}
          </>
        }
      />
    </Page>
  );
}
