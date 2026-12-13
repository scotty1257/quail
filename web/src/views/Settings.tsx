import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { List, ListItem } from '@astryxdesign/core/List';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useRef, useState } from 'react';
import type { DesktopBridge, EngineInfo } from '../desktop';
import { forgetModels } from '../modelpicker';
import type { FieldWithValue } from '../shapes';
import { setTheme, type ThemeChoice, useThemeChoice } from '../theme';
import { ErrorLine, LoadError, Loading, Page, type Request, shortDate, useLoad, usePending } from './page';

export type { FieldWithValue } from '../shapes';

type Value = string | number | boolean;

/**
 * The settings, generated from config.fields with the labels and help /settings shows, grouped by section. A
 * machine-only key (auto-approval, the sandbox, what the server runs) is shown read-only: it is changed in config.toml
 * on the machine, never from a browser. `onSet` resolves to an error sentence, or undefined when saved.
 */
export function SettingsView({
  fields,
  onSet,
}: {
  fields: FieldWithValue[];
  onSet: (key: string, value: Value) => Promise<string | undefined>;
}): ReactNode {
  const sections = [...new Set(fields.map((f) => f.section))];
  return (
    <>
      {sections.map((section) => (
        <div key={section} className="page-section">
          <Heading level={2}>{section}</Heading>
          {fields
            .filter((f) => f.section === section)
            .map((f) => (
              <Field key={f.key} field={f} onSet={onSet} />
            ))}
        </div>
      ))}
    </>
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

function Field({
  field,
  onSet,
}: {
  field: FieldWithValue;
  onSet: (k: string, v: Value) => Promise<string | undefined>;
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
    <div className="field-row field-block">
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

/** The Theme selector, showing the choice `theme`; a choice is stored in this browser. */
export function ThemeSelector({ theme }: { theme: ThemeChoice }): ReactNode {
  return (
    <Selector
      label="Theme"
      description="System follows this device's light or dark setting. Kept in this browser; the terminal has its own setting, ui.background."
      options={THEME_OPTIONS}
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

/** The passkeys and signed-in devices of a quail web server, with revoke. Not shown in the app, which has neither. */
function DeviceSections({ onError }: { onError: (message: string) => void }): ReactNode {
  const devices = useLoad(async () => (await auth('/auth/devices')) as unknown as Devices, []);
  const revoke = (body: object) =>
    auth('/auth/revoke', body)
      .then(devices.reload)
      .catch((e: Error) => onError(e.message));
  return (
    <>
      <div className="page-section">
        <Heading level={2}>Passkeys</Heading>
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
        <Text type="supporting">To add a device, run quail web enroll on the server and open the link it prints.</Text>
      </div>
      <div className="page-section">
        <Heading level={2}>Signed-in devices</Heading>
        {devices.data && (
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
        )}
      </div>
    </>
  );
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
 * What the app says about its engine: the app's version, where config.toml is with a way into it, and the engine's
 * last output whenever it stopped unexpectedly.
 */
export function EngineSection({ info, onOpenConfig }: { info?: EngineInfo; onOpenConfig: () => void }): ReactNode {
  const stopped = info && engineStopText(info);
  return (
    <div className="page-section">
      <Heading level={2}>Engine</Heading>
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
    </div>
  );
}

/** The settings page: the config fields, then the passkeys and signed-in devices with revoke (the app shows its engine). */
export function SettingsPage({
  request,
  desktop,
}: {
  request: Request;
  desktop?: Pick<DesktopBridge, 'openSettingsFile' | 'engineInfo'>;
}): ReactNode {
  const [error, setError] = useState<string>();
  const theme = useThemeChoice();
  const fields = useLoad(async () => (await request('config.fields', {})).fields as FieldWithValue[], []);
  const engine = useLoad(async () => (desktop ? await desktop.engineInfo() : undefined), []);
  const onSet = (key: string, value: string | number | boolean) =>
    request('config.set', { key, value }).then(
      // A setting can change a mode's model or which providers answer, so the remembered model list is read again.
      () => {
        forgetModels();
        return undefined;
      },
      (e: Error) => e.message,
    );
  return (
    <Page title="Settings">
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <div className="page-section">
        <Heading level={2}>Appearance</Heading>
        <div className="field-row field-block">
          <ThemeSelector theme={theme} />
        </div>
      </div>
      <LoadError what="settings" error={fields.error} onRetry={fields.reload} />
      {fields.data ? (
        <SettingsView fields={fields.data} onSet={onSet} />
      ) : (
        !fields.error && <Loading text="Loading settings…" />
      )}
      {desktop && <LoadError what="engine details" error={engine.error} onRetry={engine.reload} />}
      {desktop ? (
        <EngineSection info={engine.data} onOpenConfig={desktop.openSettingsFile} />
      ) : (
        <DeviceSections onError={setError} />
      )}
    </Page>
  );
}
