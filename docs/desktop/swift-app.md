This page describes the SwiftUI Mac app, which the Electron app in [app.md](app.md) replaces.

# The Mac app

Quail.app is a second front end to quail's engine. Each window runs its own engine process (the desktop helper, see
[helper.md](helper.md)), so a stuck or crashed engine affects one conversation, not the app. The app reads the same
config, keys and sessions as the terminal.

It is macOS only and a personal build: it isn't signed, notarised or distributed, and you build it yourself with
Xcode. What the terminal does that the app doesn't is listed in [terminal-only.md](terminal-only.md) and
`docs/parity/inventory.md`.

## Building it

You need Xcode (SwiftUI's property wrappers are macros whose plugin ships only with Xcode; the Command Line Tools
alone can build the protocol package but not the app) and the repo's `node_modules`.

    npm run mac:app
    open dist/Quail.app

This is a development build: it runs this checkout's `dist/desktop-helper.js` with the Node that ran the build, so it
works on this Mac while the checkout stays where it is. For a build that carries its own engine, pass an official
nodejs.org Node (Homebrew's can't be bundled, see [bundling.md](bundling.md)):

    node scripts/build-mac-app.mjs --bundle-node ~/Downloads/node-v24/bin/node

The build script uses `/Applications/Xcode.app` even when `xcode-select` points at the Command Line Tools. Set
`DEVELOPER_DIR` to use another Xcode.

## Using it

A new window offers a mode (Code, Chat or Ask), **Open Folder…** (⌘O), **New Chat** (in your home folder) and the
folders you opened recently; you can also drop a folder on it, on the Dock icon, or pick Quail in Finder's Open With. A
conversation window is named after its folder, with the mode and model under the name, and the app keeps one window per
folder and mode: File ▸ Open Folder… and Open Recent bring that window forward rather than start a second engine on the
folder. Return sends, Shift-Return starts a new line, and **Stop** (⌘.) interrupts a turn. The Conversation menu holds
Stop, Allow Once (⌘Return), Decline and Reveal in Finder (⇧⌘R).

The switch under the message box (and Conversation ▸ Auto Mode) switches auto mode, as shift+tab does in the
terminal: it reads **Ask first** when Quail asks before every change and an orange **Auto** when edits and safe
commands run without asking. With `autoApprove = true`, code mode opens with it on.
The switch is disabled while an approval waits: the engine refuses the change then, so turning auto on can't answer
the waiting request.

Quitting while a turn runs asks first; each conversation is saved up to where it stops. When the app opens again, macOS
brings back the windows that were open, and each one resumes its own conversation with the earlier turns shown. A
window whose conversation had no turns yet, or was deleted, starts a new one in the same folder.

When the app is in the background it bounces the Dock icon and posts a notification when a window needs an approval,
finishes a reply, hits an error or loses its engine; the Dock badge counts the approvals waiting. A notification
names the folder, never the file or command. `notify = false` under `[ui]` turns notifications off (the Dock still
bounces), and a reply quicker than `notifyAfter` seconds isn't notified; `notifyStyle` applies to the terminal only.
Quail ▸ Settings… shows whether macOS allows Quail's notifications. Notifications need the bundled app (`swift run
Quail` can't post them).

When the engine wants to change a file or run a command, a card above the message box shows what it wants to do, how
risky it is and the diff, with exactly the answers the terminal would offer: declining on the left, allowing on the
right. Return never allows: click **Allow once** (or press ⌘Return), and Escape declines. An approval waits for you
however long you take; Stop or closing the window declines it. The card (DecisionBar) draws only an approval's
`preview`, which the frame of an act for the owner (an event, a reminder, a note) now leaves out in favour of `shown`,
so it shows less for an act than the terminal and the page do until it draws `shown`.

In the conversation, a run of tool calls is one card, one line per call, with a shield on calls you approved. The
transcript follows new output while you are at its end; scroll up and it stays put, with **Jump to latest** to go back.

Hover over a recent folder and click **Continue** (or use its context menu) to pick up the folder's latest saved
conversation, as `quail -c` does; the window shows it as it was, with tool output from before marked as earlier.

For a command, **Edit command…** opens the command in a text field: change it and click **Run edited command**, or
Cancel. Running it unchanged counts as Allow once.

Not in this version yet: choosing an older saved session, slash commands and images.
Settings live in config.toml, shared with the terminal; Quail ▸ Settings… (⌘,) shows where it is and opens it. It
also shows the engine's version and, when a window's engine failed, the reason and the engine's last output, which
are kept in `~/Library/Logs/Quail/helper.log`.

## Developing it

    DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test --package-path macos/QuailApp

`macos/QuailApp` holds three targets. QuailStore folds frames into the transcript; it's a port of
`src/interaction/reduce.ts`, checked against the golden files in `test/fixtures/desktop/v1/transcripts`. QuailClient
runs the helper. Quail is the SwiftUI app. Its client tests include one against the real `dist/desktop-helper.js`
(run `npm run build` first). To run the app against a helper of your choice without building a bundle, set
`QUAIL_HELPER_NODE` and `QUAIL_HELPER_SCRIPT` and use `swift run --package-path macos/QuailApp Quail`.
