import { TextInput } from '@astryxdesign/core/TextInput';
import { ToggleButton } from '@astryxdesign/core/ToggleButton';
import { type ReactNode, type RefObject, useEffect } from 'react';
import { Search } from '../icons';
import { focusesSearch } from '../sessions';
import { onEscape } from './page';

/* The search box and the chips over a page's list: Conversations' and Projects'. */

/**
 * A page's search box: one field, a magnifier and a placeholder that says what it searches, as Settings' is; its label
 * is for a screen reader. While it is empty its end shows its key, /, which puts the keyboard in it from anywhere on
 * the page, unless it is being typed somewhere (focusesSearch). With `onClear`, Escape empties it.
 */
export function SearchBox({
  label,
  placeholder,
  value,
  onChange,
  onClear,
  inputRef,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onClear?: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}): ReactNode {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const box = inputRef.current;
      if (!box || !focusesSearch(e)) return;
      e.preventDefault();
      box.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [inputRef]);
  return (
    <div className="session-search">
      <TextInput
        ref={inputRef}
        type="search"
        label={label}
        isLabelHidden
        placeholder={placeholder}
        startIcon={Search}
        value={value}
        onChange={onChange}
        // An empty box leaves Escape to whatever else takes it.
        onKeyDown={onClear && value ? onEscape(onClear) : undefined}
        aria-keyshortcuts="/"
      />
      {/* The key is said by aria-keyshortcuts; this is its picture. A typed query takes the room. */}
      {!value && (
        <span className="session-search-key" aria-hidden="true">
          /
        </span>
      )}
    </div>
  );
}

/** A chip that narrows a list, with how many it would show: "Code 12". */
export function CountChip({
  label,
  count,
  isPressed,
  onPress,
}: {
  label: string;
  count: number;
  isPressed: boolean;
  onPress: () => void;
}): ReactNode {
  return (
    <ToggleButton
      className="chip"
      size="sm"
      label={`${label} ${count}`}
      isPressed={isPressed}
      onPressedChange={onPress}
    >
      {label} <span className="filter-count">{count}</span>
    </ToggleButton>
  );
}
