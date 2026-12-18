# Mockups of UI elements: design

Date: 2026-12-17. The approach and outline were approved in conversation ("yes correct").

## Intent

The owner wants quail to suggest UI elements, draw them as mockups and show them, so a design can be seen before
anyone commits to it. While building an app with quail, the model offers a few versions of a screen or control
before it writes the real code. The owner looks at them, picks one or points at a part of one, and saves the one
worth keeping.

Why, as the lead read it (stated to the owner and confirmed): deciding what a piece of UI should look like with quail
before it goes into a project. A mockup is a sketch to decide with. It is not the project's code.

## Goals

- A `mockup` tool the model uses to show one version of a UI element or screen as a self-contained HTML page.
- **Suggesting versions.** When asked for UI, the model makes 2 or 3 versions (A, B, C) that differ in layout or
  structure, not only in colour. It says in one line how each one differs and asks which to keep.
- **A Mockups pane** beside the transcript in Quail.app and quail web, showing a set's versions side by side when the
  column is wide enough and one at a time with an A/B/C switch when it is not. From the terminal, `/mockup` (or the
  first `show`) opens the same pane in a loopback browser window, as `/view3d` does.
- **The owner can pick and point.** "Use B" tells the model which version the owner chose. Pointing at an element in
  a version ("this button") tells the model which element. Both arrive in the next message's `<context>`, the way 3D
  selections do.
- **The model checks its own work.** A picture of a version goes back to the model, and Ornith-35B can see pictures
  (its folder has a vision projector). A text outline of the page always goes too, so a model without vision still
  gets something useful.
- **Keep.** A Keep button saves the chosen version as an HTML file in the project, at a path the owner types.
- Mockups are saved with the session and come back on resume.

## Non-goals

- Mockups in the project's own stack (React components, SwiftUI views). Turning a kept mockup into project code is
  an ordinary request to the model afterwards.
- Editing a mockup by hand in the pane (dragging, resizing, text editing). The owner points, and the model edits.
- Mockups that load anything from the network: fonts, images, CSS frameworks from a CDN.
- Pictures when no pane is open anywhere (see Approaches).
- Image-generation models. The mockup is HTML the model writes.

## Anti-goals

- A tool only a frontier model can use. One tool, flat arguments, one `action` enum, a version named by a letter.
  The model never has to send several HTML pages in one call.
- A mockup that can reach the engine, the page around it, the owner's cookies or the network. A mockup is
  model-written HTML, and the model may have read untrusted pages earlier in the conversation.
- A picture that differs from what the owner sees.
- A frame message that writes a file or speaks as the owner. Pick and Keep come only from the pane's own buttons.

## Constraints

- **The cache prefix.** The tool's schema and a short fixed `MOCKUP_GUIDE` are in the prefix only when the session
  has the tool. What exists, what the owner picked and what they pointed at go in `<context>`. Run
  `quail bench verify` after the item that adds the tool.
- **Security-sensitive code.** The frame's headers (`src/web/static.ts`, `electron/scheme.ts`,
  `src/web/viewerserver.ts`), the bridge frames (`src/engine/**`, `src/web/**`) and Keep's file write
  (`src/engine/workspace.ts` rules) all fail closed. A message from the frame that can't be read is dropped. A Keep
  path that can't be resolved inside the session folder is a refusal.
- **The client's CSP.** quail web and Quail.app serve every page with `default-src 'self'; style-src 'self';
  frame-ancestors 'none'`. A `srcdoc` or `blob:` frame would inherit that policy, so the mockup's inline styles
  would not apply. Mockups need a frame document served with its own headers.
- **Frames are JSON text capped at 1 MiB** (`MAX_FRAME_BYTES`). Mockup HTML is capped well under that (the lead's
  call: 256 KiB per version). A larger one is refused in words that name the limit.

## Approaches

1. **The pane is the only renderer (picked).** The engine stores the mockups. The browser client shows them in a
   sandboxed frame, and a picture is the frame drawing itself and sending a PNG back. What the model sees is what
   the owner sees, and one renderer serves all three surfaces. Cost: no pane open means no picture. The tool then
   says so and answers in words, and the terminal opens its window on the first `show`, so this is rare.
2. **A headless browser in the engine** (Playwright or Chrome for Testing). Pictures with no window. Rejected: a large
   new dependency on the Mac and in the Fly image, a second renderer, and a browser engine launched by the agent.
3. **Write mockups as files and let the owner open them.** Rejected: no picture for the model, no pick or point, and
   every mockup would ask for write approval.

The owner approved the design that uses 1.

The owner's first question was whether mockups should be written in the project's own stack. That question was
answered by approving the design: plain HTML (see Non-goals).

## The design

### Parts of it

| Part | Where | What it does |
|---|---|---|
| Store | `src/mockup/` | The session's mockups as plain data, changed by pure functions, saved with the session. |
| Tool | `src/tools/mockup.ts` | `mockup`, the model's one way in. |
| Frame shell | `web/mockup-frame.html` + its script | The sandboxed document a version is drawn in. It reports clicks and the outline, and draws pictures. |
| Bridge | `src/engine/protocol/`, the hub | Carries mockups to clients, picture requests to a pane, and the owner's pick, point and keep back. |
| Pane | `web/src/` | The Mockups pane in the side column. |
| Terminal window | last item | The loopback viewer server also serves the pane. |

### Store

One plain object per session:

- sets, in the order they were made. Each set has a `name` (the model's words, such as "login form") and up to 3
  versions, A to C;
- a version has its HTML, a `width` (`phone` 390, `tablet` 820, `desktop` 1280 CSS pixels; default `desktop`) and
  the time it was last changed;
- the open set and version (which the pane shows);
- the owner's pick per set, and the last element pointed at. Both are taken once by the `<context>` line, as
  `takeOwnerSelection` does in the 3D viewer.

The store is saved in a new `sessions` column as JSON, checked by a schema when it is read back, like the 3D scene.
The total per session is capped (the lead's call: 2 MiB). Past the cap, the oldest set is dropped and the answer
says so.

### The tool

`mockup`, with flat arguments:

| Action | Arguments | Answers with |
|---|---|---|
| `show` | `name`, `html`, optional `version` (`A`, `B`, `C`; default: the next free letter in that set, or a refusal naming the set's versions when it has three), optional `width` | Which version this is ("login form B, 2 of 2"), the outline, and the picture when a pane answers and the model can see images. Showing replaces a version that has the same name and letter. |
| `look` | `name`, `version` | The picture and the outline of a version already shown. |
| `list` | none | The sets, their versions, and the owner's pick for each set. |
| `remove` | `name`, optional `version` | Removes a version, or the whole set. |

- `html` arrives as a JSON string, as `write_file`'s content does. `fixArgs` repairs the usual slips: a lowercase
  letter, `version: "b"`, `width: "mobile"`, a whole HTML document wrapped in a code fence.
- The HTML is shown as given. The tool does not rewrite or check it, apart from the size cap.
- **Risk.** All actions are safe: nothing touches the project. Keep, which writes a file, is the owner's button and
  not the tool's.
- **Modes.** Chat and code, following `view3d` and `screen`: a core tool in chat, and an extra tool in code, reached
  through `tool_search` and `call_tool` when `tools.surface = "core"`.
- **`MOCKUP_GUIDE`** (fixed text, in the prefix only when the session has the tool): when asked for UI, show 2 or 3
  versions of the same set, each differing in layout or structure; keep each self-contained, with inline CSS, no
  external URLs, and placeholder images as inline SVG or CSS; look at each picture and fix what is wrong before
  telling the user; say in one line how the versions differ, then ask which to keep; when the user points at an
  element, change that element.
- **`<context>`.** While a session has mockups: which set is open, the owner's pick since the last turn
  ("The user picked login form B"), and what they pointed at
  ("In login form B the user pointed at: button "Sign in" (form > button)").
- `/mockup` shows the pane (and in the terminal opens the window). `/mockup clear` removes every set.

### Frame shell

The trust boundary. One static file, `mockup-frame.html`, with a small script. It is served at one fixed path with
its own headers, and every other file keeps the headers it has today.

- Its headers: `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'self'
  'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri
  'none'; frame-ancestors 'self'`, plus `X-DNS-Prefetch-Control: off`. Exact directives are the builder's call,
  within these rules: no network, no same-origin, framed only by quail's own page.
- The pane frames it with `sandbox="allow-scripts"` and no `allow-same-origin`, `allow-forms`, `allow-popups` or
  `allow-top-navigation`. Mockup scripts run, so tabs and hover menus work, but the frame has an opaque origin and
  can't read the page, its storage or its cookies.
- The page around it keeps `default-src 'self'`, which also sets `frame-src`, so the frame can't navigate itself to
  another host to send data out.
- The shell receives a version's HTML by `postMessage` from the pane and builds the document from it. Mockup scripts
  must run, and the shell's own listeners must survive. `document.open()` wipes listeners, so the shell parses the
  HTML and inserts the nodes itself, recreating `<script>` elements so that they run. The exact method is the
  builder's call.
- **Talking to the pane.** The pane accepts a message only when `event.source` is that frame's window and the
  message matches a small schema (outline, picture, pointed-at element). Anything else is dropped. A mockup's own
  scripts can send the same messages, so whatever arrives from the frame is data the model wrote: it is labelled as
  coming from the mockup in `<context>`, and it can only describe a point or a picture, never pick, keep or write.
- **Pointing.** In Point mode (a toggle on the pane, owned by the parent page), the shell catches clicks in the
  capture phase, outlines the element, and reports its tag, its first 60 characters of text and a short selector
  path.
- **Outline.** The shell walks the document and lists headings, buttons, links, inputs with their labels, images
  with their alt text, and the size of the page, as an indented list capped in length. Elements that overflow the
  frame's width are flagged. The model gets this outline with every `show` and `look`.
- **Picture.** The shell draws its own document into a canvas through an SVG `foreignObject`, using its computed
  styles, at the version's width and its content height (capped; the lead's call: 2000 px), and sends a PNG.
  Chromium (Quail.app, and Chrome for quail web and the terminal window) allows that canvas to be read. Where the
  browser refuses, the tool answers with the outline and says that no picture was possible.

### Bridge

New frames, following the desktop-frame recipe (schema, fixture, protocol minor version bump):

- engine to clients: the store (the HTML included, within the frame cap) whenever it changes, and in the attach
  snapshot;
- engine to one pane: "draw a picture of set X version Y", with an id so that a replayed request is ignored (as the
  3D snapshot request is), answered with the PNG and the outline;
- client to engine: the owner's pick, the pointed-at element, the open set and version, and Keep with its path.

Which pane is asked when several are connected, and the timeout, follow the 3D viewer's choices.

### Pane

A Mockups tab in the side column (`web/src/sidepane.ts`), shown when the session has mockups:

- a row of set names; the open set's versions side by side when they fit at a readable scale, else an A/B/C switch;
- each version's frame drawn at its width and scaled down to fit, with the scale shown;
- per version: **Use this** (pick), **Keep…** (a path field, defaulting to `mockups/<set>-<letter>.html` in the
  session folder), and a Point toggle for the pane;
- the layout maths (scale, side-by-side or switch) lives in a plain module a test can call, as `sidepane.ts` does.

### Keep

The owner's click, not the model's. The engine writes the version's HTML to the path, resolved against the session
folder by the workspace rules. A path outside the folder, through a symlink out, or that can't be resolved is
refused. An existing file is not overwritten unless the owner confirms in the pane. The model is told in
`<context>` that the owner kept a version and where it was saved.

### Terminal

A terminal session has no hub. As with `/view3d`, the last item has the loopback viewer server
(`src/web/viewerserver.ts`) also serve the Mockups pane and the frame shell, with the frame's headers, and open it
on `/mockup` or the first `show`. Until that item lands, a terminal session gets the outline only, which is empty
without a pane, and is told to use the app.

## Order of work

Each item is one implementer's job, with its tests. Items 1 and 2 touch disjoint files and can run in parallel.

1. Store, the `mockup` tool answering in words, saving with the session, `MOCKUP_GUIDE`, the `<context>` lines,
   `/mockup`. `quail bench verify`.
2. Frame shell and its headers on all three servers, with a security review of the headers and the message schema.
3. Bridge frames and the pane: showing sets and versions, pick, point.
4. Pictures and the outline: the round trip, pictures to the model, pruning shared with `pruneScreenshots`.
5. Keep.
6. The terminal window.
7. Desktop app check, parity inventory, README, CHANGELOG, a live Ornith check in chat mode ("make me three
   versions of a settings toggle row").

## Testing

- Store and tool: pure functions, and a session against `test/fake-ollama.ts` with a fake pane that answers picture
  requests, and with none connected.
- Headers: each server answers `mockup-frame.html` with the frame's headers and every other file with the old ones.
- Pane and shell: their pure modules (layout, message schema, outline walk over a parsed document). No test starts a
  browser.
- Keep: paths inside, outside, through a symlink, and onto an existing file.
- Live: Quail.app with Ornith-35B. The owner checks by eye that the pictures match the pane.

## Settled after the builder check

A reviewer read this document against the code. These are its findings and the lead's calls. Where a call below
disagrees with a section above, the call wins.

- **HTML is fetched, not broadcast (lead's call).** Every frame is capped at 1 MiB and the attach reply is one frame
  (`SessionSnapshot`, src/engine/hub.ts, src/engine/host.ts), so a large store would break attaching to the whole
  conversation. The store event and the attach snapshot carry only names, letters, widths, change times and picks.
  The pane fetches a version's HTML with a request answered by one reply, as `viewer.mesh` fetches the mesh.
  The 256 KiB cap per version stays, so one reply always fits.
- **The outline comes from the pane only (lead's call).** Node has no HTML parser, and adding a dependency for one
  would still not show overflow, which needs layout. With no pane connected, `show` stores the version and says it
  is saved but not drawn, and how to open the pane. In Quail.app and quail web a connected client shows the pane as
  soon as a set exists, so this mostly happens in the terminal before item 6. Item 1's words are therefore what was
  stored, plus that line.
- **Keep follows `write_file`'s rules (lead's call).** src/engine/workspace.ts has no write rules; the real ones are
  `isInside` and `writeAskReason` in src/tools/fs.ts. Keep refuses any path `writeAskReason` would ask about,
  respects the permission deny rules, and records the write in the undo journal so `/undo` reverses it. The folder
  is the session's working folder, in chat mode as in code mode. The default file name is the set name made safe:
  lowercase letters, digits and hyphens.
- **Picture size (lead's call).** The PNG sent to the model is scaled so its longer side is at most 1024 px, like a
  3D snapshot's, to keep prefill down. The owner's pane is not scaled. `MAX_IMAGES` stays 3; `pruneImages`
  (src/tools/images.ts) already handles any tool result with an image, so item 4 adds nothing there. (The document
  above said `pruneScreenshots`; that name no longer exists.) Item 7's live check notes the prompt cost of a
  three-version set.
- **Pictures are drawn with `foreignObject` everywhere (lead's call).** One renderer on every surface. The known
  gaps are canvas content, live form values, scroll position and hover states, none of which matters much for a
  static mockup. Safari refuses to let the canvas be read, so there the tool returns the outline and says that no
  picture was possible. An exact capture in Quail.app (`webContents.capturePage`) can come later if the gaps turn
  out to matter.
- **One terminal window (lead's call).** `ViewerServer` allows one page at a time, so the terminal's viewer page
  hosts both the 3D viewer and the Mockups pane over its one socket, and `TermViewer` carries both kinds of frame.
- **Code mode: a core tool (lead's call; the owner said to build without choosing).** `tools.surface` defaults to
  `"core"`, and as an extra tool `mockup` would be reached through `call_tool` with the HTML nested inside it. So
  `mockup` is a core tool in both chat and code mode. This grows every code session's fixed prompt once; item 1
  runs `quail bench verify` in code mode as well as chat mode.
- **The pane: stacked, with Compare (lead's call; the owner said to build without choosing).** The side column
  stacks its panes (`sidePanes`, web/src/views/Conversation.tsx) at about 480 px, where versions side by side would
  be drawn far too small. The Mockups pane is one more stacked pane showing one version at a time with an A/B/C
  switch. A Compare button opens all of a set's versions side by side in an overlay over the transcript, each at a
  readable scale. The existing panes are not changed.

- **WebRTC is an accepted residual risk (lead's call, after the security review of the frame).** The CSP has no
  directive Chromium enforces for WebRTC, so a mockup script could leak data through STUN or TURN. The shell removes
  the WebRTC constructors before a mockup runs, strips nested frames, embeds and resource hints (also when a script
  adds them later), and Quail.app sets `disable_non_proxied_udp`. A nested frame inserted by script still has one
  microtask before it is removed; in Chrome and Safari no UDP policy stands behind that. Closing this fully would
  need the browser's `webrtc 'block'` directive.

## Left to the builder

- How the shell inserts the HTML so that scripts run and its own listeners survive.
- The exact CSP directives, within the rules above.
- Outline format and caps; how `fixArgs` spots a fenced document.
- How the pane looks, within the client's design system (Astryx).
