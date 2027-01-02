# The desktop app

Quail.app runs quail's engine on this Mac and shows quail web's pages in native windows. A conversation in the app
can use everything the terminal can here: the local model on llama-server, the MCP servers in config.toml, any folder,
screen control, Reminders and the sandbox. It reads the same config.toml, keys, sessions and memory as the terminal.

It is a personal build for this Mac: built from this checkout, signed with a certificate you make once, never
notarised or distributed. It is an Electron app; the SwiftUI app it replaces is described in
[swift-app.md](swift-app.md) until that app is removed.

## Building it

    npm run desktop:app
    open dist/Quail-darwin-arm64/Quail.app

`npm run desktop:app` builds the CLI, the web client and the app's three bundles (`scripts/desktop-build.mjs`), then
packages them with `@electron/packager` (`scripts/desktop-package.mjs`): Electron, `dist/desktop-main.mjs`,
`dist/desktop-preload.cjs`, `dist/desktop-engine.mjs`, `dist/screen-helper.swift`, `dist/quail-disclaim` (which starts
MCP servers without the app's permissions), `dist/web` and quail's production dependencies (the same set
`scripts/production-deps.mjs` finds for the Swift app's helper). Nothing else from the checkout goes in: no sources,
source maps, tests, `macos/` or dev dependencies. It takes about ten seconds and makes an app of about 360 MB. Electron
itself comes from the download cache in `~/Library/Caches/electron`; the first build downloads it there if
`npm run desktop` hasn't already.

The build signs the app with the "Quail Local Signing" certificate when your keychain has it. Without it the build
signs ad hoc and prints a warning, and macOS will forget the app's permissions every time you rebuild; the next
section fixes that once.

To try a change without packaging, `npm run desktop` runs the app from the checkout. That run is Electron's own app
under the name Quail: macOS asks for permissions in Electron's name, and the Dock won't take a dropped folder.

## The signing certificate

macOS records Screen Recording, Accessibility, Reminders and Calendar grants against the app's code signature. An ad-hoc
signature is different on every build, so each rebuild is a new app to macOS and the grants are gone. A self-signed
certificate gives every build the same signature. Make it once:

1. Open Keychain Access and choose Keychain Access ▸ Certificate Assistant ▸ Create a Certificate….
2. Name it `Quail Local Signing`, set Identity Type to Self Signed Root and Certificate Type to Code Signing, and click
   Create. Continue past the warning about a self-signed certificate, then click Done.
3. Check it: `security find-identity -p codesigning` lists `"Quail Local Signing"`, marked `CSSMERR_TP_NOT_TRUSTED`.
   That is expected and fine: codesign signs with it anyway, and macOS only needs the signature to stay the same. (With
   `-v` the command lists valid identities only, so it hides this one.)
4. Run `npm run desktop:app`. The first signed build asks to use the certificate's key in your login keychain: enter
   your login password and click Always Allow, or the build asks on every run. The build ends with
   `signed with "Quail Local Signing"`.

The first signed build is new to macOS, so it asks for each permission once more. Every build after that keeps them.

## Checking a build

    node scripts/desktop-smoke.mjs

This runs the packaged app's binary with no window and no Dock icon (`QUAIL_DESKTOP_SMOKE=1`). It gets a temporary
HOME whose config.toml sends every model to the fake OpenAI server from the tests. The app reads that HOME's login
shell, starts its engine, opens a chat in the home folder, sends "Say OK." and waits for the reply. It prints
`smoke: ok` and the script exits 0, or `smoke:` and what went wrong, and exits 1. It never touches your quail folders,
keys or models; macOS still keeps the app's preferences file, `~/Library/Preferences/dev.quail.desktop.plist`.

## Using it

**One app, one engine.** Opening Quail starts quail's engine in the background and opens a window on Home. There is
no sign-in: the app owns its engine. Every window shows the same pages as quail web (Home, a conversation,
Conversations, Projects, Memory, and Settings and Health under the sidebar's gear), and every window talks to the one
engine. The sidebar's account row says "This Mac" and has no Sign out. Nothing listens on a
network port.

**Any folder.** File ▸ Open Folder… (⌘O), File ▸ Open Recent, a folder dropped on the Dock icon and Quail in Finder's
Open With all start a conversation in that folder. One folder dropped by itself on a window starts one there, in that
window, wherever in the window it falls. Several at once open nothing, and neither does a package, such as a `.app` or
an `.rtfd`, which Finder shows as a file: a line above the message box says so. While an open picture, or anything else
that holds what you did in it, is over the page, nothing you drop is taken, so your marks stay. Each of these, and
Projects ▸ Open a folder, opens a folder in the mode it was last opened in, and a folder new to
the app in code mode. To start a new folder in work mode, pick Work on Home and choose the folder there: Home's Mode
picker offers Chat, Code, Work and Ask, and for Code and Work its folder picker lists recent folders and Choose folder…;
a conversation with no folder starts in your home folder. Home opens in the mode and folder you last started a
conversation with, across a relaunch (today's briefing doesn't count); a folder that is gone, or that you made Quail
forget, goes back to No project. Projects shows a card for each folder you opened: its
own quail egg, the mode it opens in, its git branch and how many files changed, its latest three conversations and New
conversation. The card's ⋯ menu, or a right-click, has the other mode, all its conversations, Reveal in Finder, Pin to
top, Customize egg… and Forget. Customize egg…, or a press on the egg, chooses how it looks; the app keeps the choice with
the folder in its list. The app keeps your 20 latest folders and every pinned one, so a folder you unpin after opening
20 others leaves the page, and its egg with it. Conversations run inside your home folder
only: a folder on another volume (or in `/tmp`) is refused, and the window shows the refusal, which names the folder
quail may use.

**Dropped files.** Drop files anywhere on a conversation, or on Home, and the message box mentions them where the
caret is, or after your words when the caret is elsewhere: `@docs/notes.md` in the conversation's folder,
`@~/Documents/letter.txt` in your home folder, the whole path anywhere else. ⌘Z takes them out. Pictures are attached as
before, and while you drag, the box says which it will be. A mention is only text until you send the message; quail then
reads the file as if you had typed its path. One drop mentions 20 files at most. A file whose path has a character that
can't be seen or that breaks the line is left out; the page says which, and holds an Enter pressed in that moment once.
The terminal pane takes no files.

**The terminal pane.** Its shell keeps running while you look at another page. Closing the pane or the window ends it;
those, Reload and ⌘Q ask first while a command is running.

**Everything the terminal has on this Mac.** The local model and `/model`, the MCP servers in config.toml, screen
control, Reminders, Calendar and the sandbox all work in the app, through the same engine. One part of `/model` is the
terminal's alone: the app's model picker (Model on the home page, or the model's name under the composer) lists,
filters and switches between the local and hosted models, and a typed `/model` gives a plain list of them, but
Find on Hugging Face, downloads and model details are in the terminal's `/model` and `quail pull`. The engine gets your login shell's
environment, so PATH and the keys you export in `~/.zshrc` are there as in Terminal. If the shell doesn't answer
within five seconds, the engine gets the app's own environment with Homebrew's and `~/.local/bin`'s folders on PATH,
and Health says the keys exported in `~/.zshrc` are missing.

**Settings for the person at the Mac.** Settings can change the machine settings a browser can't: `local.*`,
auto-approve, the sandbox, permissions and the mail account (`mail.*`). So can `/tune`, whose loading values (the
context window, the prompt batch size) and Reload model a browser doesn't have. The settings of the assistant that is
being built (`assistant.*`, `sources.*`, `share.*` and `models.assistant`), which do little you can see yet, need no
passkey here as they do in a browser: whoever is at the Mac may change them. Settings shows where config.toml is,
with **Open config.toml**, the app's version, and the engine's last output whenever the engine has stopped unexpectedly
since Quail opened. Passkeys and devices aren't in the app; memory sync with quail.fly still works once
`quail remote login` has been run.

**Keys.** Settings ▸ Keys, which `/connect` opens, lists the key variables quail reads (each default provider's, such as `OPENROUTER_API_KEY`,
and the web search keys: `TINYFISH_API_KEY`, `OLLAMA_API_KEY`, `BRAVE_API_KEY`, `FIRECRAWL_API_KEY`) and says where
each comes from: Stored in Keychain, From your shell, or Not set. **Set** stores a key encrypted with macOS's
Keychain, in `~/Library/Application Support/Quail/keys.json` (readable only by you), and gives it to the running engine
at once, with no restart; a key stored here wins over one your shell exports. **Remove** takes it out, and the engine
goes back to your shell's value, if it has one. The page never reads a key back. A key the Keychain can't decrypt
(keys.json copied from another Mac) shows as Unreadable and is skipped until you set it again; a keys.json that can't
be read at all is never overwritten, so Set and Remove refuse until you delete it.

**Scheduled questions.** Settings ▸ Scheduled questions does what `/schedule` does. It lists each question with when
it runs, its next run and how the last one went (in red when something is wrong), with **Open answer** for the
conversation of the last run, **Run now**, and **Remove**, which asks first. **Add a question** takes a time and a
question, and says beside the field what quail can't read. Run a new one once while you are at the Mac, because macOS
may ask whether node may use Calendar, Reminders or a folder. Only the app has this section, and the engine refuses
its requests from anywhere else.

**Voice.** The app's pages may use the microphone, for speech only: the page can record when you press the mic
button or turn on Talk, and the microphone is open only while it records. The first time, macOS asks whether Quail may
use the microphone. If you say no, recording fails until you turn Quail on under System Settings ▸ Privacy & Security
▸ Microphone. Only the app's own pages (`quail://app`) get the microphone, never the camera, and no other page gets
either. macOS Dictation (Edit ▸ Start Dictation, or the Dictation key) still works in the message box too.

**Shortcuts from anywhere.** Two shortcuts work while another app is in front. Control-Option-Space brings Quail
forward, with the window you used last (or a new one on Home), and puts the cursor in its message box. Control-Option-D
does the same and starts dictation there, as the mic button does; press it again to stop and write the words down. On
a page with no message box (Settings, Projects, Conversations, Memory, Extensions) both go to Home and use its box.
Dictation waits a few seconds for the engine to offer voice in a window that has just opened. A shortcut another app
already holds is skipped, with a line in engine.log; free it there and reopen Quail to get it.

**Theme.** Settings' theme (System, Light or Dark) sets the whole app's, not just the page's: title bars, menus,
dialogs, the sidebar's glass and the menu-bar icon's menu follow a forced Light or Dark, and System follows the Mac.
Every open window changes with it, whichever one you chose it in.
The app remembers the choice in `theme.json`, so the next launch opens its windows in it, and a new window shows the
page's own colour before it draws, with no flash of the other scheme.
The Light theme and Dark theme chosen there are remembered in the same file, and tint the sidebar's glass and the new
window's first colour.

**Pasting images and screenshots.** Pasting in the message box attaches an image as it does in a browser, and the
app also reads what a browser can't: image files copied in Finder (PNG, JPEG, GIF, WebP, HEIC and TIFF; up to eight
at a time, each up to 20 MB) arrive as PNGs, never as Finder's icon of the file. In the app the plus under the message
box is a menu: Choose an image… opens the file picker, and Screenshot… shows your windows and screens as thumbnails
(Quail's own windows left out); pick one and it is captured at full size and attached. Screenshots need Screen
Recording: the first time, macOS asks, and while it is off the picker says so. Turn Quail on under System Settings ▸
Privacy & Security ▸ Screen Recording, then quit and reopen Quail.

**Closing a window never stops work.** The conversation keeps running in the engine and stays under Recent, and an
approval waits for you however long you take. The app keeps running with no window open; click the Dock icon for a
new one. A new window opens a step down and right of the one in front, never exactly on top of another.

**Telling you when something needs you,** in every conversation, whether or not a window shows it:

- The Dock badge counts the approvals waiting, and the Dock icon bounces when one more starts waiting while Quail is in
  the background.
- A notification says when an approval is waiting, when a reply is ready (one that took longer than `notifyAfter`
  seconds under `[ui]`), when a turn stops with an error, and when the engine stops. It names the folder only, never a
  file, a command or the model's words. You get none for the conversation in the window you're looking at, and
  `notify = false` under `[ui]` turns off all but the engine's. Clicking one brings forward a window showing that
  conversation, or opens one.

**The menu-bar icon.** Quail keeps a ring in the menu bar that says the same at a glance: empty when nothing runs,
half filled while a turn runs, filled with the count beside it while something waits for you, and with a dot in the
middle when a reply was ready while Quail was in the background (bringing Quail to the front clears the dot). macOS
tints it for a light or dark menu bar.

Its menu has a status line ("2 running · 1 waiting") that counts what it lists, then your conversations under Waiting
for you, Running and New reply, as the sidebar marks them, whether or not a window shows them. A click brings Quail
forward on that conversation, also when it has finished or been read elsewhere since the menu was opened; the page of
one that was deleted says so and offers a new one. Each list names five and then says "2 more…", which shows Quail, as
Show Quail does; New Conversation and Quit Quail come last. A conversation is named by its title and its folder ("Fix
the login · quail"), which a notification never does: this menu opens only when you click it. The engine tells the app
what the lists hold each time one of them or a title changes (`conversations` in `electron/messages.ts`), and a menu is
replaced only then, so one you have open stays open while a reply streams.

**The Dock icon's menu** has New Conversation and the five folders you opened last, under the names Open Recent gives
them. A click opens a conversation there in the mode the folder was last opened in.

**Keeping the Mac awake.** While a turn runs in any conversation, Quail keeps the Mac from going to sleep on its own,
so a long reply from the local model finishes with nobody at the keyboard. The display still sleeps, and closing the
lid or choosing Sleep still sleeps the Mac. On battery it is the same. Going to sleep while a turn runs, and waking,
each write a line to engine.log, so a turn that stopped over sleep can be explained.

**Markdown documents.** Quail is the Mac's Markdown reader and editor too. A `.md` (or `.markdown`, `.mdown`, `.mkd`)
file opened from Finder, with `open`, Open With or File ▸ Open File… (⌥⌘O) gets a window of its own, with no sidebar
and no engine: the file rendered for reading, with its name and folder above. Edit puts an editor beside a live
preview (the editor alone in a narrow window), and Save or ⌘S writes it back, keeping the file's permissions and each
line's own ending (and a byte-order mark, which the page doesn't show), and writing through a symlink to its target.
A file deleted while it is open comes back when you save, with the same permissions, line endings and Finder tags.
Saving over a read-only file asks first, once in each window, and the file stays read-only; one locked in Finder has
to be unlocked there. A save that fails says why and keeps your text; Retry saves it again. The title bar shows the
file's icon (⌘-click it for its folders) and the close button's dot while there are unsaved changes; closing then asks
before discarding them. If another app saved the file since, Save asks whether to keep your version or reload theirs,
and a window with nothing edited picks up their changes when you come back to it. Opening a file that is already open
brings its window forward, by whichever path or symlink you opened it, and document windows reopen at the next launch.
A window may read and save only the files the app opened in it. Relative links and images show as text.

To make Quail the default app for Markdown files, run `npm run desktop:default-markdown` once after building. It
registers the built app with Launch Services and makes it the default for `net.daringfireball.markdown`, the type the
app declares for those extensions; rebuilding keeps the default.

**Menus.** Quail ▸ Settings… (⌘,) opens Settings in the front window, keeping what you were typing there. File has
New Conversation (⌘N), New Window (⇧⌘N), Open Folder… (⌘O), Open File… (⌥⌘O), Open Recent, Save (⌘S), and Export as
Markdown… and Export as HTML…, which save the conversation in front as `/export` and `/export html` do. The
Conversation menu has Stop (⌘.),
Allow Once (⌘Return), Decline and Reveal in Finder (⇧⌘R), each enabled when the conversation in front can use it.

**Find.** Edit ▸ Find… (⌘F) opens a small bar at the top right of the window that marks every match in the page and
counts them. Find Next (⌘G) or Return goes on, Find Previous (⇧⌘G) or ⇧Return goes back, and Escape closes the bar and
puts the keyboard back where it was. It searches what the page shows, in any case: a conversation, a Settings page, the
Changes pane or a document, but not the sidebar, the terminal pane, text boxes or anything folded away. The bar is the
page's own (`web/src/views/Find.tsx`), not Electron's `findInPage`, which would match the bar's text and the sidebar's.

**Moving about.** The View menu has Hide Sidebar (⌃⌘S), Back (⌘[), Forward (⌘]), and Previous Conversation (⌥⌘↑) and
Next Conversation (⌥⌘↓), which go through the conversations as the sidebar lists them and stop at its ends. A document
window has none of these. Help has Keyboard Shortcuts (⌘/), a list of the app's keys that a second ⌘/ closes, then Quail
Guide and What's New. A key that leaves the page waits while an image is open, so what you drew on it is not lost.

**Right-click.** The menu holds what the thing under the pointer can do. Text you type in has up to five spellings for a
misspelled word and Add to Dictionary, then Cut, Copy, Paste, Paste and Match Style and Select All. Paste is there also
when nothing was copied: macOS asks you before an app looks. Selected text has Look Up, Copy and Start Speaking, and words
in an answer have Quote in Message. A link has Open Link and Copy Link, a picture Copy Image. In a mockup, which the model
wrote, there is Copy alone. A conversation in the sidebar or on the Conversations page opens its own ⋯ menu, with Open in
new window and Reveal in Finder. The terminal pane has no menu.

**Quitting.** ⌘Q asks first while a turn runs in any conversation, shown or not. Quitting saves every conversation and
stops what the engine started: background commands, MCP servers and language servers. Quit within seconds of an answer
and the engine first remembers what you said (`memory.capture = "auto"`), for ten seconds at most. One that hangs exits
anyway after fifteen. The next launch reopens the windows that were open, on the pages they showed.
Logging out, restarting or shutting down the Mac quits Quail without the question, as Ctrl-C does on a development
run, so every conversation is saved and the logout isn't held up; a document with unsaved changes still asks.

**When the engine stops.** If the engine exits unexpectedly, the app restarts it and every window reconnects; a
notification says so, and Settings shows when it stopped and its last output. When that takes longer than a second, a
quail on the message box says so (on home it sleeps beside the greeting, elsewhere it stands in the corner), and you can
keep typing. If the engine stops six times in a minute (a config.toml it can't read, say), the app stops restarting it.
The quail then offers **Show log**, which opens the engine's output in Settings, and **Start again**: fix the cause,
then press it.

**Its own permissions.** macOS asks for Screen Recording, Accessibility, Reminders, Calendar (to control the app, and to
see your calendars) and, the first time you record, the microphone in Quail's name, and lists Quail under System
Settings ▸ Privacy & Security. The app asks for no camera or Bluetooth access.

**Electron's runAsNode fuse stays on.** Electron can be built so its binary refuses to run as plain Node
(`ELECTRON_RUN_AS_NODE=1`). Quail is not built that way, because it runs as Node twice: the app reads your login
shell's environment by running its own binary as Node from that shell, and the engine runs quail's own TypeScript
language server the same way. It means a program already running as you could run code as Quail, and so with
Quail's Screen Recording and Accessibility grants. That gives such a program no reach it doesn't already have: it
could as well edit config.toml or `~/.zshrc`, which Quail runs.

**Where it keeps things.** Open windows and recent folders are in `~/Library/Application Support/Quail`
(`windows.json`, `recent.json`, `theme.json`). The engine's output is in `~/Library/Logs/Quail/engine.log`. Everything else (config,
sessions, memory, llama-server's log) is in quail's usual folders, shared with the terminal.

## Live checks

These need the screen and your permission prompts, so they are done by hand after a build. They assume the signing
certificate exists.

1. **Permissions are Quail's.** Open the app, start a chat and ask it to look at the screen ("What's on my screen?").
   macOS asks for Screen Recording and for Accessibility for **Quail**, not Terminal or Electron. Grant both in System
   Settings ▸ Privacy & Security (reopen Quail if macOS asks you to), ask again, and it describes the screen.
2. **Permissions survive a rebuild.** Quit Quail, run `npm run desktop:app`, open the new build and ask again. No
   prompt comes: the stable signature kept the grants.
3. **Local tools.** With llama-server not running, start a chat on the local model: the app starts llama-server, the
   answer comes, and its log is in quail's data folder (`~/.local/share/quail/llama-server.log`). An MCP server in
   config.toml that runs with `npx` lists its tools (`/mcp`).
4. **The Dock and windows take folders.** Drop a folder on Quail's Dock icon, once with the app running and once with
   it quit: a conversation starts in that folder each time. Drop one on an open window, on the message box too: a
   conversation starts there in that window. Drop a text file on the window: the message box mentions it.
5. **TypeScript diagnostics.** In a folder with no `node_modules`, ask the app to write a `.ts` file with a type error.
   The edit's result lists the error, from quail's own TypeScript language server.
