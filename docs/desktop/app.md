# The Mac app

Quail.app is a second front end to quail's engine. Each window runs its own engine process (the desktop helper, see
[helper.md](helper.md)), so a stuck or crashed engine affects one conversation, not the app. The app reads the same
config, keys and sessions as the terminal.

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

The bolt in the toolbar (and Conversation ▸ Auto Mode) switches auto mode, as shift+tab does in the terminal. With
`autoApprove = true`, code mode opens with it on, and an orange **Auto** badge stays in the status line while it is.
The switch is disabled while an approval waits: the engine refuses the change then, so turning auto on can't answer
the waiting request.

Quitting while a turn runs asks first; each conversation is saved up to where it stops.

When the app is in the background it bounces the Dock icon and posts a notification when a window needs an approval,
finishes a reply, hits an error or loses its engine; the Dock badge counts the approvals waiting. Notifications need
the bundled app (`swift run Quail` can't post them).

When the engine wants to change a file or run a command, a bar above the composer shows what it wants to do, how risky
it is and the diff, with exactly the answers the terminal would offer. Return never allows: click **Allow once** (or
press ⌘Return), and Escape declines.

Hover over a recent folder and click **Continue** (or use its context menu) to pick up the folder's latest saved
conversation, as `quail -c` does; the window shows it as it was, with tool output from before marked as earlier.

Not in this version yet: choosing an older saved session, slash commands, images, and editing a proposed command.
Settings live in config.toml, shared with the terminal; Quail ▸ Settings… (⌘,) shows where it is and opens it.

## Developing it

    DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test --package-path macos/QuailApp

`macos/QuailApp` holds three targets. QuailStore folds frames into the transcript; it's a port of
`src/interaction/reduce.ts`, checked against the golden files in `test/fixtures/desktop/v1/transcripts`. QuailClient
runs the helper. Quail is the SwiftUI app. Its client tests include one against the real `dist/desktop-helper.js`
(run `npm run build` first). To run the app against a helper of your choice without building a bundle, set
`QUAIL_HELPER_NODE` and `QUAIL_HELPER_SCRIPT` and use `swift run --package-path macos/QuailApp Quail`.
