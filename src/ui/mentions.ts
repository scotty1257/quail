/** The path list for input with no `@` in it: one array, so it never resets the completer's ranking memo. */
const NO_PATHS: string[] = [];

/** The paths the completer offers: the folder's files once the input has an `@`, otherwise none (and no listing). */
export function mentionCandidates(value: string, cwd: string, paths: (cwd: string) => string[]): string[] {
  return value.includes('@') ? paths(cwd) : NO_PATHS;
}
