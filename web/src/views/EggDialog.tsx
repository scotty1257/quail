import { useAppShellMobile } from '@astryxdesign/core/AppShell';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { eggSeed } from '../../../src/art/egg';
import { automaticLook, type EggLook, MARKS, PATTERNS, randomLook, SHELLS } from '../../../src/art/egglook';
import { nameInOneLine } from '../../../src/util/text';
import { ProjectEgg } from '../pixel/Egg';
import type { Project } from '../projects';
import { ErrorLine, saveAndClose, usePending } from './page';

/** Saves the egg chosen for a project, or with none the automatic one. It rejects with a sentence when refused. */
export type SetEgg = (project: Project, egg: EggLook | undefined) => Promise<void>;

/** Whether two choices are the same egg; none is the automatic one. */
const isSameEgg = (a: EggLook | undefined, b: EggLook | undefined): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.shell === b.shell &&
    a.marks === b.marks &&
    a.pattern === b.pattern &&
    a.seed === b.seed);

/**
 * Customize egg…: a project's egg, chosen or drawn by lot. It is open while there is a `project`, which is the project
 * as it was then: a list read again meanwhile changes nothing in it. A press beside the dialog leaves it open, since
 * that would lose the choices.
 */
export function EggDialog({
  project,
  onSave,
  onClose,
  onLateError,
}: {
  project?: Project;
  onSave: SetEgg;
  onClose: () => void;
  /** Hears why a save was refused once its dialog had been closed. */
  onLateError: (message: string) => void;
}): ReactNode {
  // The heading keeps the project's name while the dialog closes, after `project` is cleared.
  const last = useRef(project);
  if (project) last.current = project;
  const shown = last.current;
  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };
  return (
    <Dialog isOpen={project !== undefined} onOpenChange={onOpenChange} purpose="form" width={700}>
      <DialogHeader
        title={<span className="egg-dialog-title">{`Egg for ${nameInOneLine(shown?.name ?? '')}`}</span>}
        onOpenChange={onOpenChange}
      />
      {project && <EggForm project={project} onSave={onSave} onClose={onClose} onLateError={onLateError} />}
    </Dialog>
  );
}

/**
 * The choices and their preview. An automatic egg stays as it is until something is chosen; until then the nearest
 * choices are marked (automaticLook), and the first one made goes on from them. While a save is out nothing can be
 * chosen, since the dialog closes on its answer; Cancel still closes it, and then the answer closes no other.
 */
function EggForm({
  project,
  onSave,
  onClose,
  onLateError,
}: Parameters<typeof EggDialog>[0] & { project: Project }): ReactNode {
  const [egg, setEgg] = useState(project.egg);
  const [error, setError] = useState<string>();
  const [saving, runSave] = usePending();
  const save = useRef<HTMLButtonElement>(null);
  const { isMobile } = useAppShellMobile();
  const isOpen = useRef(false);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);
  const look = egg ?? automaticLook(eggSeed(project.key));
  const choose = (choice: Partial<EggLook>) => setEgg({ ...look, ...choice });
  const submit = () => {
    if (isSameEgg(egg, project.egg)) return onClose();
    setError(undefined);
    const close = () => isOpen.current && onClose();
    void saveAndClose(runSave, () => onSave(project, egg), close).catch((e: Error) =>
      isOpen.current ? setError(e.message) : onLateError(e.message),
    );
  };
  return (
    <form
      className="egg-form"
      data-narrow={isMobile || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <ErrorLine text={error} onDismiss={() => setError(undefined)} next={() => save.current} />
      <div className="egg-choices">
        <div className="egg-preview">
          <ProjectEgg of={project.key} look={egg} className="egg-preview-art" />
          <Button
            variant="secondary"
            label="Surprise me"
            isDisabled={saving}
            onClick={() => setEgg(randomLook(look))}
          />
        </div>
        <div className="egg-sets">
          <Choices
            legend="Shell"
            options={SHELLS}
            value={look.shell}
            onChoose={(shell) => choose({ shell })}
            isDisabled={saving}
            draw={({ shell }) => <Swatch colour={shell} />}
          />
          <Choices
            legend="Markings"
            options={MARKS}
            value={look.marks}
            onChoose={(marks) => choose({ marks })}
            // A plain egg has nothing to colour.
            isDisabled={saving || look.pattern === 'plain'}
            draw={({ colour }) => <Swatch colour={colour} />}
          />
          <Choices
            legend="Pattern"
            options={PATTERNS}
            value={look.pattern}
            onChoose={(pattern) => choose({ pattern })}
            isDisabled={saving}
            draw={({ id }) => <ProjectEgg of={project.key} look={{ ...look, pattern: id }} className="egg-sample" />}
          />
        </div>
      </div>
      <div className="egg-foot">
        <Button
          variant="ghost"
          label="Use automatic egg"
          isDisabled={saving || egg === undefined}
          onClick={() => setEgg(undefined)}
        />
        <div className="egg-answers">
          <Button variant="secondary" label="Cancel" onClick={onClose} />
          <Button ref={save} type="submit" variant="primary" label={saving ? 'Saving…' : 'Save'} isDisabled={saving} />
        </div>
      </div>
    </form>
  );
}

const Swatch = ({ colour }: { colour: string }) => (
  <span className="egg-swatch" style={{ '--egg-swatch': colour } as CSSProperties} />
);

/**
 * One set to choose from: radio buttons drawn as what they stand for, so the arrow keys move through them. A colour is
 * never told by colour alone: the one chosen is named beside the set's name, and each has its name for a screen reader
 * and a tooltip.
 */
function Choices<T extends { id: string; label: string }>({
  legend,
  options,
  value,
  onChoose,
  draw,
  isDisabled = false,
}: {
  legend: string;
  options: readonly T[];
  value: T['id'];
  onChoose: (id: T['id']) => void;
  draw: (option: T) => ReactNode;
  isDisabled?: boolean;
}): ReactNode {
  const name = useId();
  return (
    <fieldset className="egg-set" disabled={isDisabled}>
      <legend className="egg-legend">
        {legend}
        <span className="egg-chosen" aria-hidden="true">
          {options.find((o) => o.id === value)?.label}
        </span>
      </legend>
      <div className="egg-options">
        {options.map((option) => (
          <label key={option.id} className="egg-option" title={option.label}>
            <input
              type="radio"
              className="sr-only"
              name={name}
              value={option.id}
              aria-label={option.label}
              checked={option.id === value}
              onChange={() => onChoose(option.id)}
            />
            {draw(option)}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
