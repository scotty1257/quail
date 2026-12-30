import { Button } from '@astryxdesign/core/Button';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useState } from 'react';
import type { EffectView } from '../../../../src/interaction/assistant';
import { editOf } from '../../assistant';
import { ButtonRow } from './ButtonRow';

type Field = NonNullable<EffectView['fields']>[number];

/** What a field of its type says under it, where its value must be written in one way. */
const HINT: Partial<Record<Field['type'], string>> = {
  when: 'Write it as 2026-12-31 14:00, or a date alone.',
  minutes: 'In minutes, such as 45.',
  inputs: 'As JSON, as it was.',
};

/**
 * Change it: the card's fields, each with what it is now. Do it sends only those the owner changed, all at once, and
 * there is no second card, since they have just read their own words (spec-autonomy 7.3). It is no form, so Enter in a
 * field sends nothing: a yes is always a press.
 */
export function EditFields({
  fields,
  about,
  pending,
  onDo,
  onBack,
}: {
  fields: readonly Field[];
  /** The card's title, for the buttons' names. */
  about: string;
  pending: boolean;
  /** Says yes with the changed fields; what the engine answers shows on the card. */
  onDo: (edit: Record<string, unknown>) => Promise<void>;
  onBack: () => void;
}): ReactNode {
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<{ name: string; text: string }>();
  const set = (name: string) => (value: string) => {
    setTyped((was) => ({ ...was, [name]: value }));
    setProblem(undefined);
  };
  const doIt = () => {
    const made = editOf(fields, typed);
    if ('problem' in made) setProblem(made.problem);
    else void onDo(made.edit);
  };
  return (
    <div className="assistant-edit">
      {fields.map((field) => {
        const value = typed[field.name] ?? field.value;
        const status = problem?.name === field.name ? { type: 'error' as const, message: problem.text } : undefined;
        return field.type === 'text' || field.type === 'inputs' ? (
          <TextArea
            key={field.name}
            label={field.label}
            description={HINT[field.type]}
            value={value}
            onChange={set(field.name)}
            rows={Math.min(12, Math.max(3, value.split('\n').length))}
            status={status}
            isDisabled={pending}
          />
        ) : (
          <TextInput
            key={field.name}
            label={field.label}
            description={HINT[field.type]}
            value={value}
            onChange={set(field.name)}
            status={status}
            isDisabled={pending}
          />
        );
      })}
      <ButtonRow>
        <Button
          variant="primary"
          size="sm"
          label="Do it"
          aria-label={`Do it, as changed: ${about}`}
          isDisabled={pending}
          onClick={(e) => {
            // The rest of a double click is no press of its own.
            if (!(e.detail > 1)) doIt();
          }}
        />
        <Button variant="secondary" size="sm" label="Back" isDisabled={pending} onClick={onBack} />
      </ButtonRow>
    </div>
  );
}
