/**
 * Whether this is the engine inside the desktop app, an Electron process, rather than one in a terminal or on a
 * server. Only for wording: in the app the advice is about Quail itself (macOS lists Quail, not a terminal, under
 * Privacy & Security), and there is no terminal to restart.
 */
export function inDesktopApp(versions: object = process.versions): boolean {
  return (versions as { electron?: string }).electron !== undefined;
}
