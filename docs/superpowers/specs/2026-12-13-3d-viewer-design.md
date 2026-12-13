# 3D model viewer the agent can drive: design

Date: 2026-12-13. Approach and outline approved in conversation: "yeah looks good".

## Intent

The owner wants quail to have a built-in 3D model viewer that the agent works in: it loads a part, turns, zooms,
pans and clips it, recolours faces, selects vertices, edges and faces, plants flag notes on them, and takes pictures
in which those flags show. The owner sees the same viewer and can drive it by hand.

Why, as the lead reads it (stated to the owner, not contradicted): reviewing CAD parts with quail. The agent looks at
a part, points at features, and both of them see the same marked-up view.

## Goals

- Load **STEP, IGES, STL and OBJ**. BREP and PLY too, because they cost almost nothing once those work. 3MF and glTF
  are a last, optional item: drop them if they are not cheap.
- One viewer, in the browser client, shown by the desktop app and by quail web. A terminal session opens the same
  viewer in a window.
- The agent can: set the view (named views or angles), zoom, pan, clip with a plane, colour faces, select vertices,
  edges and faces, add, change and remove flags, and take a snapshot.
- Flags are visible in every snapshot and in the owner's view, and stay attached to their piece of the part as the
  view turns.
- The owner can orbit, pan and zoom by hand, click to select, and add or edit flags. The agent is told what the
  owner selected.
- A model that cannot see images still gets a useful answer: every action answers in words.

## Non-goals

- Editing geometry, measuring between picked points, exploded views, assemblies as a tree, animations, materials and
  textures, drawings and PMI.
- Opening a part from Finder as a document window (the Markdown route). Parts open through a conversation.
- Pictures with no viewer open (see Approaches).
- Anything for other machines or users.

## Anti-goals

- A tool only a frontier model can use. The tool must be drivable by Ornith: one tool, flat arguments, enums, parts
  named by short numbers, never by coordinates the model has to guess.
- A picture that differs from what the owner sees.
- Viewer state that changes the cached prefix. Whatever changes per turn goes in `<context>`.

## Constraints

- CLAUDE.md's definition of done, the layering rules in docs/architecture.md, and the recipes there for a tool, a
  desktop frame and a slash command.
- `src/web/**`, `src/desktop/hub.ts`, `src/server.ts` and `src/tools/fs.ts` fail closed. Opening a part is a file
  read: it follows the same path rules, deny rules and sensitive-path checks as `read_file`.
- The page's Content-Security-Policy (src/web/static.ts) stays as it is. That is why parsing happens in the engine:
  the browser needs no WebAssembly.
- Tests run with no browser, no GPU and no network.
- New dependencies, each with its reason in the commit body: a three.js-class WebGL library for the client
  (hand-writing orbit controls, clipping caps and picking is not worth it), and OpenCascade compiled to WebAssembly
  for STEP, IGES and BREP (there is no other practical reader). The lead believes `three` and `occt-import-js` are
  the right packages but is working from memory: **the implementer checks each package's current documentation
  before relying on its API**, and says so if a better-kept alternative exists.

## Approaches

1. **The viewer is the only renderer (picked).** The engine reads the file and owns the scene; the browser client
   draws it; a snapshot is the client drawing the engine's scene to a fixed-size picture and sending it back. What
   the agent sees is what the owner sees, the owner's clicks can select for the agent, and there is one renderer.
   Cost: no viewer open, no picture. The tool then says so in words and still answers with facts.
2. **A second, software renderer in the engine.** Pictures with no window, and fully testable. Rejected: two
   renderers to keep in agreement (clip caps, flags, colours), and the picture is not the owner's view.
3. **Everything in the client, including parsing.** Rejected: the agent would know nothing about a part until a
   window is open, the CSP would need to allow WebAssembly, and a text-only model would get nothing.

The owner picked 1.

## The design

### Parts of it

| Part | Where | What it does |
|---|---|---|
| Readers | `src/model3d/` | Turn a file into one mesh: positions, triangles, and (for STEP, IGES, BREP) which triangles belong to which CAD face. STL (text and binary), OBJ and PLY are read by quail's own code. |
| Topology | `src/model3d/` | Turn any mesh into numbered **faces**, **edges** and **vertices**, the same way for every format. |
| Scene | `src/model3d/` | The viewer's whole state as plain data, changed by pure functions. |
| Tool | `src/tools/` | `view3d`, the agent's one way in. |
| Bridge | `src/desktop/protocol/`, the hub | Carries the scene to clients, the mesh to the viewer, snapshots and the owner's actions back. |
| Viewer | `web/src/` | Draws the scene, lets the owner drive it, answers snapshot requests. |
| Terminal window | last item | A terminal session serves the viewer page on loopback and opens it. |

### Topology: how pieces get their numbers

- A **face** is a group of triangles. For STEP, IGES and BREP it is the CAD face the kernel reports. For STL, OBJ and
  PLY, quail welds coincident vertices and grows regions across triangle edges whose crease angle is under a
  threshold (the lead's call: 30°, a constant with its reason in a comment).
- An **edge** is a chain of triangle edges that separates two faces, or bounds one (an open boundary). Derived from
  the mesh for every format, so STEP and STL behave alike.
- A **vertex** is where edges end or meet.
- Each is named by a letter and a number: `f12`, `e40`, `v7`. Numbering is deterministic for a given file, so a saved
  session's flags still point at the same pieces.
- Each piece carries facts the tool can say in words: a face's area, centre, average normal, and kind (`plane`, or
  `curved`; recognising cylinders is the builder's call if it is cheap); an edge's length and its two faces; a
  vertex's position. Lengths are in the file's units; the unit is named only when the file states it.

### Scene

One plain object per session, saved with the session:

- the file's path and a fingerprint (size and modified time);
- camera: target, direction (azimuth and elevation), distance, perspective or orthographic;
- clip: off, or one plane by axis (`x`, `y`, `z`), position and which side is kept, drawn with a cap;
- colours: a map from face to colour, plus a part colour;
- selection: a list of piece names;
- flags: an id, the piece it is attached to, and its text;
- whether piece numbers are drawn, and for which kind.

On resume the file is read again from its path. If it is missing or its fingerprint changed, quail says so and keeps
the view but drops flags and colours whose pieces no longer exist.

Reading a file runs off the engine's main thread: a large STEP takes seconds and the engine must keep answering its
clients. Size limits (file bytes, triangle count) are the builder's call; over the limit is a plain refusal that
names the limit.

### The tool

`view3d`. (The outline called it `model`; `/model` already means the language model, so the lead renamed it.)
Flat arguments, one `action` enum, modelled on the screen tool:

| Action | Arguments | Answers with |
|---|---|---|
| `open` | `path` | Size (bounding box), counts of faces, edges and vertices, the largest faces by name. |
| `info` | `target` (a piece, or nothing for the part) | That piece's facts, or the part summary and current view state. |
| `view` | `preset` (`front`, `back`, `left`, `right`, `top`, `bottom`, `iso`) or `azimuth` + `elevation`; optional `target` to look straight at a face | The new view in words. |
| `zoom` | `factor`, or `target` to fit a piece, or nothing to fit the part | — |
| `pan` | `direction` (`left`, `right`, `up`, `down`), `amount` as a fraction of the view | — |
| `clip` | `axis`, `position` as a fraction 0–1 through the part, `flip`; or `off` | — |
| `color` | `target` (pieces, or `part`), `color` (a named colour or hex), or `reset` | — |
| `select` | `target` (pieces), or `clear`; or `near` + `kind` to take what lies under a point of the last snapshot | The selected pieces' facts. |
| `flag` | `target`, `text` to add; `id` + `text` to change; `id` + `remove` | The flag's id. |
| `snapshot` | `numbers` (`faces`, `edges`, `vertices`, `none`) | The picture, and the visible pieces in words. |
| `reset` | — | Clears view, clip, colours, selection (not flags). |

- `target` takes one name or several separated by commas or spaces (`f12, f13`). `fixArgs` repairs the usual slips
  (`F12`, `face 12`, a number where a list is meant).
- Every action that changes the scene works with no viewer open and answers in words. Only `snapshot` and
  `select near` need a viewer.
- **Risk.** `open` is a file read, with the path rules of `read_file`. The rest are safe. A snapshot counts as
  reading the file for the egress guard, as `open` does.
- **Modes.** Chat and code. The system prompt gets a short fixed `VIEW3D_GUIDE` (open, then snapshot with numbers,
  then act on numbers, then snapshot to check), only when the session has the tool. This changes the prefix once;
  `quail bench verify` is run after.
- **`<context>`.** While a part is open, each user message's context block says which file is open and what the
  owner has selected since the last turn.
- `/view3d <path>` opens a part by hand, and `/view3d` alone shows the viewer.

### Snapshots

- The engine asks one connected viewer for a picture. The viewer draws the engine's scene to an off-screen target of
  fixed size (the lead's call: 1024×768, so pictures do not depend on window size), draws flags and piece numbers on
  top, and sends a PNG back.
- With the same pass it draws every piece in a unique flat colour and reads that back. This gives the list of
  **visible** pieces and how much of the picture each covers, which the tool returns in words (capped, largest
  first), and it is how a click or `select near` finds the piece under a point.
- The picture goes to the model through `ToolResult.images` only when `canSeeImages()` is true. The words go always.
- Pictures are pruned like screenshots: collected up to a small maximum, then all but the newest dropped, for the
  cache reason written in src/tools/screen.ts. Share that logic; do not copy it.
- No viewer connected, or no answer within a timeout: an error in plain English that says how to open the viewer.
  Which viewer is asked when several are connected is the builder's call.

### Flags

A flag is a pin at its piece (a face's centre, an edge's midpoint, a vertex), a leader line and a text box.
Placement is a pure function of the projected pin positions and label sizes: labels sit outside the part's outline,
do not overlap each other, and leaders do not cross where that can be avoided. A flag whose piece is hidden (behind
the part or clipped away) is drawn dimmed with a dashed leader, so no note silently disappears from a picture. The
same function lays out the owner's view and the snapshot.

### Bridge

New frames, following the desktop-frame recipe (schema, fixture, protocol minor version bump). The Swift shapes in
`macos/` are not updated: that app is replaced.

- engine → clients: the scene (whole object; it is small) whenever it changes;
- engine → a viewer: "draw a snapshot", answered with the PNG and the visible-piece list;
- client → engine: the owner's camera after a hand move (debounced), the owner's selection, flag edits;
- the mesh: fetched by the viewer by id, as binary, over whatever the client already uses to reach its engine. It is
  never embedded in a JSON frame. It is served only to an authenticated client of that session.

The owner's hand moves update the engine's scene, so the next snapshot is the view on screen.

### Viewer

A pane beside the conversation, shown when the session has a part open, hidden otherwise. It has the canvas, view
preset buttons, a selection filter (face, edge, vertex), a clip toggle with a slider, and add, edit and remove for
flags on the selection. It follows the client's existing design system. Camera maths, flag layout, colour-id
encoding and scene-to-draw-list translation live in plain modules a test can call; the WebGL calls stay thin.

### Terminal

A terminal session has no page. The last item: on `/view3d` or the first `open`, the session serves the viewer page
on loopback and opens it in the browser. Loopback only, a random one-time token in the URL, an origin check, and
refusal on anything unreadable. Until that item lands, a terminal session gets words only and is told to use the
app.

## Order of work

Each item is one implementer's job, with its tests. 1 → 2 → 3 touch the engine; 4 can start once 3's scene type is
fixed.

1. Mesh type, STL, OBJ and PLY readers, topology, piece facts.
2. STEP, IGES and BREP through OpenCascade, off the main thread.
3. Scene, the `view3d` tool answering in words, saving with the session, the `<context>` line, `/view3d`.
4. Bridge frames and mesh delivery; the viewer pane drawing the scene (view, clip with cap, colours, selection
   highlight, numbers); the owner's orbit, pan, zoom and click-select.
5. Flags: layout, drawing, the owner's editing.
6. Snapshots: the round trip, visible pieces, `select near`, pictures to the model, pruning.
7. Desktop app check, parity inventory, README, CHANGELOG.
8. The terminal window.
9. Optional: 3MF and glTF.

## Testing

- Readers and topology: small fixtures in the repo (a cube and a holed plate as STL and OBJ, a small STEP and IGES
  file) with exact expected counts and areas.
- Scene and tool: through a session against `test/fake-ollama.ts`, with a fake viewer client that answers snapshot
  requests, and with none connected.
- Client: the pure modules. No test starts a browser.
- Live: the desktop app with Ornith on a real STEP part, driven from a prompt, checked by eye.

## Settled after the builder check

A reviewer read this document against the code. What it found, and the lead's calls (marked):

- **Mesh delivery (lead's call).** The desktop app's window reaches its engine only through a MessagePort of JSON
  text frames capped at 1 MiB (`src/desktop/channel.ts`, `MAX_FRAME_BYTES`), and `quail://` serves only `dist/web`.
  So the mesh travels as a **binary message from engine to client on the existing channel** (a WebSocket binary
  message, a MessagePort ArrayBuffer), sent only to a client following that session. Binary from client to engine is
  still refused and still counts towards the invalid-frame cut-off. One mechanism serves both surfaces. This relaxes
  a fail-closed rule in one direction only, so the item gets a security review of `channel.ts` and its tests.
- **Code mode (lead's call).** `view3d` follows `screen`: a core tool in chat, an extra tool in code (reached
  through `tool_search` and `call_tool` when `tools.surface = "core"`), with its guide in the prompt. The live
  Ornith check runs in chat mode.
- **quail web (lead's assumption, the owner to confirm).** `open` takes a path on the engine's disk. On Fly that
  means only files in cloned projects; there is no upload. No upload item is planned.
- **Path rules.** `view3d` joins `READ_TOOLS` (`src/settings.ts`) and the egress guard's path readers
  (`src/agent/egress.ts`), or uses `readTaint`. A part outside the session folder taints the conversation, as any
  outside read does; that will be the usual case for CAD files, and later network calls then ask.
- **Snapshot taint.** `readTaint` gets only raw arguments and `snapshot` has no path, so it reads the open file from
  the scene and fails closed when it cannot, as `screenReadTaint` does.
- **Pruning.** `pruneScreenshots` (`src/tools/screen.ts`) already counts every tool message with images. Move or
  rename it; add no logic.
- **The snapshot request.** The hub has no engine-to-one-client request: events fan out and are replayed. The
  request carries an id so a replayed one is ignored, and the current scene is part of the attach snapshot
  (`snapshotResult`, `src/desktop/host.ts`).
- **Tools reaching the host.** `ToolContext` gains a member for the viewer, threaded where `canSeeImages` is.
- **Where the scene lives.** `/code` and `/chat` replace the Session object, so the scene is not kept in a tool
  closure as `screen`'s state is. It is saved in a new `sessions` column. A session with no messages is not saved
  today, so a part opened with `/view3d` before any message is saved at the first turn.
- **The PNG.** Base64 in a JSON frame, as `turn.submit` images are. A picture over the frame cap is reported in
  words.
- **Worker.** Nothing in quail uses a worker thread yet: the item adds a worker entry to `scripts/build.mjs`,
  `scripts/desktop-build.mjs` and the cloud build. WebAssembly in the engine has a precedent
  (`@vscode/tree-sitter-wasm`, kept external).
- **Terminal.** A terminal session has no hub or host, so the terminal item is a viewer-only page with its own small
  loopback server. The viewer in item 4 depends on a narrow interface (scene in, mesh in, actions and snapshots out)
  so it runs outside the main app.
- Slash handlers live in `src/interaction/slash/index.ts`, not where docs/architecture.md says; the lead corrects
  that recipe in item 7.

## Left to the builder

File and module names inside `src/model3d/`; frame names; size limits and timeouts; cylinder recognition; tessellation
fineness for CAD files; how the pane is laid out; which connected viewer answers a snapshot.
