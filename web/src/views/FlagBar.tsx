import { Button } from '@astryxdesign/core/Button';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import type { ReactNode } from 'react';
import { MAX_FLAG_TEXT } from '../../../src/model3d/scene';
import type { ViewerSource } from '../viewer/link';

/** A flag being written: a new one on `target` (no id), or flag `id`'s text being changed. */
export interface FlagEditing {
  id?: number;
  target: string;
  text: string;
}

/**
 * What Save sends the engine: a new flag on the target, or the flag's new text. Nothing for text that is only spaces:
 * the engine would refuse it.
 */
export function flagSave(editing: FlagEditing): Parameters<ViewerSource['sendFlag']>[0] | undefined {
  const text = editing.text.trim();
  if (!text) return undefined;
  return editing.id === undefined ? { target: editing.target, text } : { id: editing.id, text };
}

/**
 * The viewer's flag controls, under the stage. Closed, "Add flag" opens an empty editor on the one selected piece.
 * Open (from Add flag, or from a click on a flag's box), a text field limited to MAX_FLAG_TEXT characters with Save,
 * Remove (for a flag that exists) and Cancel. The flags drawn always come from the engine's scene; this only edits.
 */
export function FlagBar({
  selection,
  editing,
  disabled,
  onEdit,
  onSave,
  onRemove,
}: {
  selection: readonly string[];
  editing: FlagEditing | undefined;
  disabled: boolean;
  /** Opens, changes (text) or closes (undefined) the editor. */
  onEdit: (next: FlagEditing | undefined) => void;
  onSave: (editing: FlagEditing) => void;
  onRemove: (id: number) => void;
}): ReactNode {
  if (!editing) {
    const target = selection.length === 1 ? selection[0] : undefined;
    return (
      <div className="viewer-bar">
        <Button
          variant="ghost"
          size="sm"
          label="Add flag"
          isDisabled={disabled || target === undefined}
          onClick={() => target && onEdit({ target, text: '' })}
        />
        <Text type="supporting">
          {target ? `Pin a note to ${target}.` : 'Select one piece to flag it, or click a flag to edit it.'}
        </Text>
      </div>
    );
  }
  const save = () => {
    if (flagSave(editing)) onSave(editing);
  };
  return (
    <div className="viewer-bar">
      <div className="viewer-flag-text">
        <TextInput
          label={
            editing.id === undefined ? `New flag on ${editing.target}` : `Flag #${editing.id} on ${editing.target}`
          }
          size="sm"
          value={editing.text}
          hasAutoFocus
          placeholder="A short note"
          description={`${editing.text.length} of ${MAX_FLAG_TEXT} characters`}
          onChange={(text) => onEdit({ ...editing, text: text.slice(0, MAX_FLAG_TEXT) })}
          onEnter={save}
        />
      </div>
      <div className="viewer-group">
        <Button variant="primary" size="sm" label="Save" isDisabled={disabled || !flagSave(editing)} onClick={save} />
        {editing.id !== undefined && (
          <Button
            variant="ghost"
            size="sm"
            label="Remove"
            isDisabled={disabled}
            onClick={() => editing.id !== undefined && onRemove(editing.id)}
          />
        )}
        <Button variant="ghost" size="sm" label="Cancel" onClick={() => onEdit(undefined)} />
      </div>
    </div>
  );
}
