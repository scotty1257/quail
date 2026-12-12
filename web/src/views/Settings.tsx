import { type ReactNode, useState } from 'react';
import type { FieldWithValue } from '../shapes';
import { ErrorLine, Page, type Request, shortDate, useLoad } from './page';

export type { FieldWithValue } from '../shapes';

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
  onSet: (key: string, value: string | number | boolean) => Promise<string | undefined>;
}): ReactNode {
  const sections = [...new Set(fields.map((f) => f.section))];
  return (
    <>
      {sections.map((section) => (
        <section key={section} className="settings-section">
          <h2>{section}</h2>
          {fields
            .filter((f) => f.section === section)
            .map((f) => (
              <Field key={f.key} field={f} onSet={onSet} />
            ))}
        </section>
      ))}
    </>
  );
}

function Field({
  field,
  onSet,
}: {
  field: FieldWithValue;
  onSet: (k: string, v: string | number | boolean) => Promise<string | undefined>;
}) {
  const [result, setResult] = useState<string>();
  const id = `field-${field.key}`;
  const save = async (value: string | number | boolean) => {
    const error = await onSet(field.key, value);
    setResult(error ?? (field.applies === 'restart' ? 'Saved. It applies when quail restarts.' : 'Saved.'));
  };
  const disabled = !field.editable;
  let control: ReactNode;
  if (field.kind === 'bool') {
    control = (
      <input
        id={id}
        type="checkbox"
        defaultChecked={field.value === true}
        disabled={disabled}
        onChange={(e) => void save(e.target.checked)}
      />
    );
  } else if (field.kind === 'choice') {
    control = (
      <select
        id={id}
        defaultValue={String(field.value ?? '')}
        disabled={disabled}
        onChange={(e) => void save(e.target.value)}
      >
        {(field.choices ?? []).map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    );
  } else {
    control = (
      <input
        id={id}
        type={field.kind === 'number' ? 'number' : 'text'}
        defaultValue={field.value === undefined || field.value === null ? '' : String(field.value)}
        min={field.min}
        max={field.max}
        disabled={disabled}
        onBlur={(e) => {
          if (e.target.value === String(field.value ?? '')) return;
          void save(field.kind === 'number' ? Number(e.target.value) : e.target.value);
        }}
      />
    );
  }
  return (
    <div className={field.kind === 'bool' ? 'field field-bool' : 'field'}>
      <label htmlFor={id}>{field.label}</label>
      {control}
      <p className="field-help">
        {field.help}
        {disabled && <span className="badge">Set in config.toml on the machine</span>}
      </p>
      {result && <p className="field-result">{result}</p>}
    </div>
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

/** The settings page: the config fields, then the passkeys and signed-in devices with revoke. */
export function SettingsPage({ request }: { request: Request }): ReactNode {
  const [error, setError] = useState<string>();
  const fields = useLoad(async () => (await request('config.fields', {})).fields as FieldWithValue[], []);
  const devices = useLoad(async () => (await auth('/auth/devices')) as unknown as Devices, []);
  const revoke = (body: object) =>
    auth('/auth/revoke', body)
      .then(devices.reload)
      .catch((e: Error) => setError(e.message));
  const onSet = (key: string, value: string | number | boolean) =>
    request('config.set', { key, value }).then(
      () => undefined,
      (e: Error) => e.message,
    );
  return (
    <Page title="Settings">
      <ErrorLine text={error ?? fields.error} onDismiss={() => setError(undefined)} />
      {fields.data && <SettingsView fields={fields.data} onSet={onSet} />}
      <section className="settings-section">
        <h2>Passkeys</h2>
        <ul className="plain-list">
          {devices.data?.passkeys.map((p) => (
            <li key={p.id} className="row-between">
              <span>
                {p.device} <span className="muted">added {shortDate(p.created)}</span>
              </span>
              <button type="button" className="quiet danger" onClick={() => void revoke({ passkey: p.id })}>
                Remove
              </button>
            </li>
          ))}
        </ul>
        <p className="field-help">To add a device, run quail web enroll on the server and open the link it prints.</p>
        <h2>Signed-in devices</h2>
        <ul className="plain-list">
          {devices.data?.devices.map((d) => (
            <li key={d.device} className="row-between">
              <span>
                {d.device} {d.current && <span className="badge">This device</span>}
              </span>
              <button type="button" className="quiet danger" onClick={() => void revoke({ device: d.device })}>
                Sign out
              </button>
            </li>
          ))}
        </ul>
        <ErrorLine text={devices.error} />
      </section>
    </Page>
  );
}
