# Desktop native modules

Nine Electron main-process modules, each put to one job in Quail.app. Pure decisions live in small modules under
`electron/` (tested under plain Node, as `electron/attention.ts` is); `electron/main.ts` only wires them to Electron.
Every new IPC channel goes through `listen`/`answer` (app pages only) and reads its arguments by shape.

## Items

### A. Presence: powerSaveBlocker, Tray, nativeImage, powerMonitor (main process only)

- **Keep awake.** While any conversation has a turn running (Attention's `running` > 0) the app holds
  `powerSaveBlocker.start('prevent-app-suspension')`, and stops it when the count drops to 0. The display may still
  sleep. Pure: `wakeLockStep(holding, running) → 'start' | 'stop' | undefined`. Wired in `updateDock`.
- **Menu-bar icon (Tray).** One Tray icon, a template image so macOS tints it. Three states from the counts:
  `waiting > 0` → "needs you" (filled glyph, title shows the waiting count); else `running > 0` → "busy" (half glyph);
  else "idle" (outline glyph). "Done" is a reply ready while the app was in the background: the attention notify path
  marks it, and focusing the app clears it (dot glyph). Its menu: a status line ("2 running · 1 waiting"), Show Quail,
  New Conversation, Quit Quail. Pure: `trayState(counts, done) → { glyph, title, tooltip, status }`.
- **Icons (nativeImage).** The glyphs are drawn in code, not shipped files: a pure function returns BGRA pixels for a
  glyph at 16 pt and 32 px (@2x), anti-aliased by coverage, and `nativeImage.createFromBitmap` builds the image,
  `setTemplateImage(true)`. Test the pixels (alpha inside the ring, clear outside).
- **Sleep, wake and shutdown (powerMonitor).** `shutdown` (macOS logout or shut down) quits without Quit's question,
  as a signal does, so every conversation is saved and the logout is not held up. `resume` posts `{ type: 'resumed' }`
  to the engine, which logs it; `suspend` while a turn runs writes a line to engine.log, so a turn that stopped over
  sleep can be explained. `on-battery` while a turn runs on the local model: no action (keep-awake still applies).

### B. Shortcuts and theme: globalShortcut, nativeTheme

- **Global shortcuts.** Two system-wide shortcuts, registered at launch, unregistered on `will-quit`:
  `Control+Option+Space` brings Quail forward (the last focused app window, or a new one on Home) and focuses the
  message box; `Control+Option+D` does the same and starts or stops dictation in that window's message box (the mic
  button's action). New DesktopCommand kinds: `focusComposer` and `toggleDictation`. A shortcut another app holds is
  skipped with a line in engine.log; it never stops the app.
- **Theme.** The page reports Settings' theme choice (`system` | `light` | `dark`) through a new bridge call
  `theme(choice)`; the main process sets `nativeTheme.themeSource`, so title bars, menus, dialogs, the glass and the
  Tray's menu follow a forced theme, and stores the choice in `theme.json` (userData). New windows take their
  `backgroundColor` from `nativeTheme.shouldUseDarkColors` and the page colours in `web/src/theme.ts`'s THEME_COLOR,
  so a window doesn't flash the wrong colour before its page paints.

### C. Keys in the Keychain: safeStorage

- Settings (desktop only) gets a **Keys** section listing the key variables quail reads (the providers' `apiKeyEnv`
  defaults and the search providers' keys), each marked "Stored in Keychain", "From your shell" or "Not set", with Set
  and Remove. The page never receives a value back.
- The main process encrypts with `safeStorage.encryptString` and keeps `{ name: base64 }` in `keys.json` (userData,
  mode 0600, written atomically). The engine's environment is the login shell's with the stored keys on top (a stored
  key wins). Setting or removing posts `{ type: 'env', vars }` to the running engine (a removed key falls back to the
  shell's value, or is deleted), so no restart is needed: quail reads keys from `process.env` when called.
- Fails closed: a name outside the list, a value that is empty, over 4 KB or holds a line break is refused with a
  sentence; encryption unavailable refuses Set; an entry that won't decrypt is skipped and shows "Unreadable" until it
  is set again. An unreadable keys.json is never overwritten by a Set that would lose other entries: it refuses.

### D. Paste and capture: clipboard, desktopCapturer

- **Paste.** When a paste in the message box carries no image file, the composer asks the bridge
  (`clipboardImages()`). The main process returns the clipboard's image (`clipboard.readImage()` as PNG) or, for files
  copied in Finder (`public.file-url`), those that are images by extension (png, jpg, jpeg, gif, webp, heic → PNG via
  nativeImage), up to 8 files and 20 MB each. The page turns them into `File`s and attaches them as a pasted image.
- **Screenshot.** The composer's attach menu gets "Screenshot…" in the app. It lists windows and screens from
  `desktopCapturer.getSources` (names and small thumbnails, Quail's own windows left out) in a picker; the chosen one is
  captured at full size and attached. Screen Recording is Quail's grant already; without it the picker says so and
  names System Settings ▸ Privacy & Security ▸ Screen Recording.

## Waves

Wave 1: A and C (main.ts regions apart). Wave 2: B and D. Each item lands as its own commits.
