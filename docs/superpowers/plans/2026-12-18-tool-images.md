# Tool images Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tools can show the user images: MCP tools' image results are kept, and a new `generate_image` tool makes
pictures through OpenRouter.

**Architecture:** A new client-only field on `ToolResult`, `shownImages`, carries saved image files by path, the way
`map` and `sources` carry what the clients draw. The terminal prints each path as a link. The web and desktop apps
fetch the bytes with a new `image.read` request, answered with a binary message like `viewer.mesh`, and fenced to the
session's `.quail/images/`. Both features save their pictures with one helper and fill the same field.

**Tech Stack:** TypeScript, Node built-ins (`fetch`, `node:fs`), zod protocol schemas, Ink (terminal), React (web),
vitest.

**Spec:** docs/superpowers/specs/2026-12-18-tool-images-design.md

## Global Constraints

- The model never sees `shownImages`. `canonicalMessage` (`src/agent/request.ts`) must keep leaving it out, so the cache prefix is unchanged.
- Images are saved under `<session cwd>/.quail/images/` and named `YYYY-MM-DD-<8 hex>.<ext>`. Saved sessions hold the path only, never base64.
- Image types: png, jpeg, webp, gif, recognised by their magic bytes, not by any mime string a server sends.
- The largest image saved or served is 20 MB.
- Frames stay under `MAX_FRAME_BYTES`, so image bytes travel only as a binary message.
- `generate_image` defaults to the model `google/gemini-3.1-flash-image`, set by the config key `imageModel`.
- The missing-key error names `OPENROUTER_API_KEY`.
- `src/engine/hub.ts` and `src/web/**` are security-sensitive. An unreadable path, a path outside the folder, or a symlink out of it is a refusal.
- Every environment variable a test path reads is set with `vi.stubEnv`. Network calls use a fake server or an injected `fetch`.
- The protocol minor version goes up by one (10 → 11).

## Review Focus

1. A chat session whose folder is the home folder: images go to `~/.quail/images/` and still display in all clients.
2. `image.read` for a path outside `.quail/images/`, with `..`, through a symlink pointing out, or to a non-image file is refused.
3. An MCP image part with bad base64, a non-image payload or more than 20 MB is named in the output, and nothing is saved or thrown.
4. A `generate_image` reply with no image (the model refused or answered in text) is an error that quotes the model's text.
5. A reopened conversation whose image file has since been deleted: the web shows a "Image not found" tile, and the terminal still prints the path.

---

### Task 1: The shown-images field, end to end, without the web view

**Files:**
- Create: `src/tools/toolimages.ts`, `src/interaction/images.ts`
- Modify: `src/tools/registry.ts`, `src/agent/toolcall.ts`, `src/agent/toolrunner.ts`, `src/agent/request.ts`,
  `src/interaction/replay.ts`, `src/interaction/blocks.ts`, `src/interaction/reduce.ts`,
  `src/engine/protocol/events.ts`, `src/engine/protocol/version.ts`, `src/ui/components.tsx`
- Test: `test/shown-images-session.test.ts` (modelled on `test/map-session.test.ts`), `test/toolimages.test.ts`,
  `test/toolline.test.ts`

**Interfaces:**
- Produces:
  - `type ShownImage = { path: string; mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' }`, exported from `src/tools/registry.ts`. `path` is absolute.
  - `ToolResult.shownImages?: ShownImage[]`, documented as "pictures for the user; the model never sees them". `ShownBeside` adds `'shownImages'`.
  - `StoredMessage.shownImages?: ShownImage[]`.
  - `imageMime(data: Buffer): ShownImage['mime'] | undefined` in `src/tools/toolimages.ts`, sniffing by magic bytes.
  - `saveToolImage(cwd: string, data: Buffer): ShownImage` in `src/tools/toolimages.ts`. It throws an Error with user-facing text when the data isn't a supported image or is over `MAX_TOOL_IMAGE_BYTES`.
  - `MAX_TOOL_IMAGE_BYTES = 20 * 1024 * 1024` and `TOOL_IMAGE_DIR = '.quail/images'` in `src/tools/toolimages.ts`.
  - `readShownImages(v: unknown): ShownImage[] | undefined` in `src/interaction/images.ts`. It is a hand validator, because the page bundles no zod, and it drops malformed entries.
  - Protocol: `toolResultSchema` gains `shownImages: z.array(z.strictObject({ path: z.string(), mime: z.enum([...]) })).optional()`. `PROTOCOL.minor` becomes 11.
  - Block `kind:'tool'` gains `shownImages?: ShownImage[]`, set by `endTool` unless `isError`.

- [ ] **Step 1: Write the failing tests**
  - `toolimages.test.ts`: `saveToolImage(tmp, pngBytes)` writes `tmp/.quail/images/<YYYY-MM-DD>-<8 hex>.png` (match `/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.png$/`) and returns `{ path, mime: 'image/png' }`. `imageMime` detects png, jpeg, webp and gif, and returns undefined for text. `saveToolImage` throws on text bytes and on a 20 MB + 1 buffer.
  - `shown-images-session.test.ts`: a fake tool returning `shownImages`:
    - reaches the `tool_end` event;
    - passes `decodeFrame` after `projectEvent`;
    - lands on the reduced block;
    - is saved on the stored message;
    - is absent from `canonicalMessage`;
    - comes back through `replayFrames` and `replayItems`;
    - is dropped by `readShownImages` when malformed (`[{ path: 3 }]`).
  - `toolline.test.ts`: with links on, a result with `shownImages` renders a line `image: .quail/images/x.png` whose OSC 8 target is the file URL.
- [ ] **Step 2: Run them and see them fail.** Run `npx vitest run test/toolimages.test.ts test/shown-images-session.test.ts test/toolline.test.ts`. Expected: FAIL (module or field missing).
- [ ] **Step 3: Implement.** Follow `map` and `sources` through every file listed: `toolrunner.ts` `write` and the `isError` clearing, `request.ts` `shownImages(m)` beside `shownMap`, `replay.ts` `replayedResults`, and `reduce.ts` `endTool`. In `components.tsx`, add `ImagesLink` beside `MapsLink`, using `fileLink` from `src/links.ts` with the path shown relative to cwd.
- [ ] **Step 4: Run them and see them pass.** Then run `npm run check`. Expected: green.
- [ ] **Step 5: Commit** with `feat(tools): tool results can show the user saved images`.

### Task 2: `image.read`, the fenced byte channel (after Task 1, in parallel with Tasks 4 and 5)

**Files:**
- Modify: `src/engine/protocol/intents.ts`, `src/engine/protocol/results.ts`, `src/engine/hub.ts`
- Test: `test/hub-image-read.test.ts` (modelled on the `viewer.mesh` hub tests)

**Interfaces:**
- Consumes: `TOOL_IMAGE_DIR`, `MAX_TOOL_IMAGE_BYTES`, `imageMime` (Task 1).
- Produces: the intent `'image.read': { conversationId: string; path: string }`. The reply is `{ imageId: string; bytes: number; mime: ShownImage['mime'] }`, followed by one binary message, exactly as `viewer.mesh` sends its mesh (`sendMesh`). On refusal it is a normal error reply with a user-facing message.

- [ ] **Step 1: Write the failing tests.** Create a conversation whose cwd is a temp dir.
  - Reading `<cwd>/.quail/images/a.png` returns its bytes and mime.
  - These are refused, and no binary message is sent:
    - `<cwd>/secret.png`
    - `<cwd>/.quail/images/../x.png`
    - a symlink in `.quail/images` pointing outside
    - `<cwd>/.quail/images/notes.txt`, which holds text with a `.png` name (refused because of the sniffed bytes)
    - a missing file, with the message `Image not found`
    - an unknown conversation
    - a client without binary support
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement** the handler in `hub.ts`.
  - Resolve the conversation's cwd.
  - Take `realRoot(<cwd>/.quail/images)` and `realTarget(path)` from `src/pathutil.ts`. Require `within(root, target)`, a regular file and size ≤ `MAX_TOOL_IMAGE_BYTES`.
  - Sniff the mime from the bytes. Any failure is a refusal.
- [ ] **Step 4: Run them and see them pass.** Then run `npm run check`.
- [ ] **Step 5: Commit** with `feat(engine): clients can read a tool's saved images`.

### Task 3: Web and desktop show tool images (after Tasks 2 and 5)

**Files:**
- Create: `web/src/views/ToolImages.tsx`
- Modify: `web/src/activity.ts`, `web/src/rows.ts`, `web/src/views/Transcript.tsx`, `web/src/app.css`
- Test: `test/web-rows.test.ts`, `test/web-transcript.test.ts`

**Interfaces:**
- Consumes: the block's `shownImages` (Task 1), `image.read` through `requestBinary` in `web/src/connection.ts` (Task 2), `ImageViewer`.
- Produces: `turnImages(steps)` in `activity.ts`, the sibling of `turnMaps`, done steps only and de-duplicated by path. Rows carry `images` the way they carry `maps`, in chat, ask, code and work layouts.

- [ ] **Step 1: Write the failing tests.**
  - In `web-rows`, a finished tool with `shownImages` yields the images row or piece after it, for both `groupRowsFor` and `runRows`. An errored or running tool yields none.
  - In `web-transcript`, static markup has a button labelled `Open image` for one image and `Open image 1 of 2` for two.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement `ToolImages`.**
  - For each image, request `image.read`, turn the binary into a `blob:` URL (the CSP allows `blob:`), and revoke it on unmount.
  - Show a thumbnail button that opens `ImageViewer` read-only, like `SentImages`.
  - A refused read shows a quiet tile reading `Image not found`.
  - Style it in `app.css` with the existing `.sent-image` look.
- [ ] **Step 4: Run them and see them pass.** Then run `npm run check`. Check that the existing `test/web-style-rules.test.ts` still passes.
- [ ] **Step 5: Commit** with `feat(web): tool images show in the conversation`.

### Task 4: MCP image results (after Task 1, in parallel with Tasks 2 and 5)

**Files:**
- Modify: `src/mcp/client.ts` (`CallReply` content gains `data?: string`; `callTool` and `callResult` take options), `src/mcp/tools.ts` (`run` passes `ctx.cwd` and `ctx.canSeeImages`)
- Test: `test/mcp.test.ts`, using the `serverWith(onCall)` harness

**Interfaces:**
- Consumes: `saveToolImage`, `ShownImage` (Task 1).
- Produces: `callTool(name, args, signal, o?: { cwd?: string; seesImages?: boolean })`.
  - With a `cwd`, each `{ type: 'image', data }` part is saved. The output gets `Image saved to .quail/images/<file>`, and the result gets `shownImages`.
  - When `seesImages`, the base64 also goes into `images`.
  - Without a `cwd`, the old `[image … omitted]` stays.

- [ ] **Step 1: Write the failing tests.** A tools/call reply holding a PNG part and a text part gives:
  - output with the text and the saved line;
  - a file on disk;
  - `shownImages` with one entry;
  - `images` only when `seesImages: true`.

  These parts give output `[image omitted: <reason>]`, save nothing and don't throw:
  - bad base64;
  - text bytes declared `image/png`;
  - a part over 20 MB.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** Use the sniffed mime, not the server's `mimeType`.
- [ ] **Step 4: Run them and see them pass.** Then run `npm run check`.
- [ ] **Step 5: Commit** with `feat(mcp): images from MCP tools are kept and shown`.

### Task 5: The `generate_image` tool (after Task 1, in parallel with Tasks 2 and 4)

**Files:**
- Create: `src/tools/imagegen.ts`
- Modify: `src/config/index.ts` (`Config.imageModel`, `DEFAULTS`, `CONFIG_TEMPLATE`), `src/config/fields.ts`, `src/modes/index.ts` (chat list; code list via `extra`; one prompt guide line), `src/interaction/approvals.ts`, `web/src/activity.ts` (verb and label tables only)
- Regenerate: `test/fixtures/tool-treatment.json`, `test/fixtures/tool-schemas.json` (`WRITE_TOOL_FIXTURES=1`), `docs/parity/*` (`npm run parity`)
- Test: `test/imagegen.test.ts`

**Interfaces:**
- Consumes: `saveToolImage`, `ShownImage` (Task 1); `remoteModel('openrouter/x')` from `src/llm/providers.ts` for the base URL, key and headers.
- Produces:
  - `imageGenTool`, named `generate_image`, with schema `{ prompt: string; image?: string }`.
    - `prompt` is described as "What to draw, in detail".
    - `image` is described as "Optional path to an image to edit or build on".
  - Risk is `'write'`, so it asks unless auto mode or allowed for the session. `traits` mark it `sendsOut`. The `image` path gets the same read checks as `read_file`'s path: copy how `read_file` declares them.
  - Description: `Make a picture from a description and save it in the project. Costs money: only when the user asks for an image.`
  - Prompt guide line: `- generate_image: make a picture when the user asks for one, then tell them the saved path.`

- [ ] **Step 1: Write the failing tests.** Inject `fetch` through an options parameter, as `src/llm/openrouter.ts` does, and use `vi.stubEnv('OPENROUTER_API_KEY', 'k')`.
  - The request is a POST to `<base>/chat/completions` with:
    - `model: 'google/gemini-3.1-flash-image'`;
    - `modalities: ['image', 'text']`;
    - `stream` absent;
    - the prompt as a text part;
    - with `image`, a data-URL `image_url` part.
  - A reply with `choices[0].message.images[0].image_url.url` = a PNG data URL saves the file. The output names the relative path and includes the model's text, if any, and `shownImages` has one entry.
  - Config `imageModel` changes the model sent.
  - With no key (`vi.stubEnv('OPENROUTER_API_KEY', '')` and no stored key), the error output contains `OPENROUTER_API_KEY`.
  - HTTP 402 gives an error naming the status and OpenRouter's message.
  - A reply with text and no image gives an error quoting the text.
  - The tool is in the chat and code lists and not in ask or work.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** Use a 120 s timeout combined with `ctx.signal`. Regenerate the fixtures and parity docs.
- [ ] **Step 4: Run them and see them pass.** Then run `npm run check`. Run `quail bench verify` if the prefix test suite doesn't already cover the new tool list.
- [ ] **Step 5: Commit** with `feat(tools): generate_image makes pictures through OpenRouter`.

### Lead, after each task

Review the diff against this plan and CLAUDE.md, cherry-pick it onto `main`, and run `npm run check`.

Once all the tasks are in:
- Add CHANGELOG lines under `## [Unreleased]`.
- Document `generate_image`, MCP images and `imageModel` in the README.
- Commit those docs by path. CHANGELOG.md already holds the author's uncommitted lines: stage only the new hunk.
