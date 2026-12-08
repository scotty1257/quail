/**
 * What a command handler returns instead of calling Ink callbacks. Once handlers move out of the UI, each one returns a
 * list of these and the TUI or the Mac app carries them out. Nothing returns them yet; they are the shape that move
 * will use.
 */
export type CommandEffect =
  | { kind: 'notice'; text: string }
  | { kind: 'markdown'; text: string }
  | { kind: 'presentPicker'; title: string; items: { label: string; value: string }[] }
  | { kind: 'presentConflict'; action: 'undo' | 'rewind'; files: string[] }
  | { kind: 'copyText'; text: string }
  | { kind: 'saveMarkdown'; suggestedName: string; markdown: string }
  | { kind: 'openSettings' }
  | { kind: 'requestExit' };
