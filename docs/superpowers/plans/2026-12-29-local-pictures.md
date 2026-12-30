# Pictures drawn on this Mac: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Draw and edit pictures on this Mac with an uncensored model: `/image`, a local `generate_image`, and a Pictures page in the app.

**Architecture:** `src/images/` runs stable-diffusion.cpp's `sd-server` as a child on a private unix socket, queues one drawing at a time per process, and keeps every picture in a private library. `generate_image`, `/image` and the hub all go through one `Pictures` object per process. The hub serves the page over new `pictures.*` methods and a `pictures` frame, to the Mac app's own windows only.

**Tech Stack:** TypeScript, `node:http` over a unix socket, zod, Ink, React with Astryx, vitest. No new dependency.

**Spec:** docs/superpowers/specs/2026-12-29-local-pictures-design.md, and its mockup.

## Global Constraints

- The prompt is passed on byte for byte. No filter, rewriting, classifier or refusal text anywhere.
- With `images.local` on, on a Mac, no failure ever falls back to OpenRouter. `/image` and the page never use OpenRouter at all.
- Local drawing applies when `config.images.local && process.platform === 'darwin'`; otherwise `generate_image` works through OpenRouter exactly as today.
- Quick: 8 steps, CFG 1, `negative_prompt: ""`, LoRA `turbo-8step.safetensors` at 1. Best: 35 steps, CFG 5, `negative_prompt: " "`, `lora: []`. Both: `er_sde`, `simple`, `flow_shift` 2.0, `embed_image_metadata: false`, `preview: "proj"`, `output_format: "png"`, `vae_tiling_params: { enabled: true, tile_size_w: 512, tile_size_h: 512, target_overlap: 0.25 }`.
- Square 1024 × 1024, portrait 832 × 1248, landscape 1248 × 832. An edit: source's proportions, about 1024² points, sides divisible by 32.
- Library: `join(dataDir(), 'pictures')`, folder 0700, files 0600, never synced.
- `src/engine/**` named in CLAUDE.md is security-sensitive: anything but `client.operator === true` is refused.
- The tool list stays byte-identical whatever the config or platform: one description for `generate_image`.
- Tests never start the real server, open `~/models-image` or touch the real data folder; they use `test/fake-sd.ts` and temp folders.
- Comments, copy and commits follow CLAUDE.md. Implementers leave README, CHANGELOG, PLAN and `docs/guide` to the lead and report a proposed CHANGELOG line.

## Review Focus

1. A phone photo to edit (HEIC, or a JPEG lying on its side by its EXIF tag): it is turned upright and converted, and the edit has its proportions. (Task 1)
2. Stop pressed while the job waits in line, while the server starts, and in the last second: the job ends as stopped, nothing is saved, and the next one starts. (Task 2)
3. The server dies in the middle (memory): the drawing fails with what to do, and the next one starts a new server. (Task 1)
4. A prompt that starts with `--`, has quotes, newlines, emoji or an `@name` that is no file: it arrives as typed. (Task 4)
5. The page is closed or reloaded in the middle of a drawing: it goes on, and the page that comes back shows it. (Tasks 5, 6)

---

### Task 1: The engine that draws one picture

**Files:**
- Create: `src/images/request.ts`, `src/images/server.ts`, `src/images/draw.ts`, `test/fake-sd.ts`, `test/images-draw.test.ts`
- Modify: `src/config/index.ts`, `src/config/fields.ts` (section `Pictures`; `images.server` and `images.model` join `OPERATOR_ONLY` in `src/engine/data.ts`), `src/advice.ts` if its pattern fits

**Interfaces — produces:**

```ts
// request.ts (pure)
export type Shape = 'square' | 'portrait' | 'landscape';
export type Quality = 'quick' | 'best';
export interface Size { width: number; height: number }
export interface Ask { prompt: string; shape: Shape; quality: Quality; source?: Buffer; seed: number }
export function sizeFor(shape: Shape, source?: Size): Size;
export function pictureSize(bytes: Buffer): Size | undefined;            // png and jpeg headers
export function requestBody(ask: Ask, size: Size): Record<string, unknown>;
// server.ts
export interface ImagesConfig { local: boolean; server: string; model: string }  // Config['images'], '~' allowed
export const drawsHere = (config: Config, platform = process.platform): boolean;
export function missingParts(images: ImagesConfig): string[];            // absolute paths of files that are not there
export class ImageServer {                                               // one child, started on first use
  constructor(o: { images: () => ImagesConfig; spawn?: …; idleMs?: number });
  request(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
  stop(): void;                                                          // synchronous: kills the child, removes the folder
}
// draw.ts
export interface Progress { stage: 'starting' | 'reading' | 'drawing' | 'finishing'; step?: number; steps?: number; secondsLeft?: number; preview?: string }
export interface Drawn { bytes: Buffer; size: Size; ms: number }
export async function drawPicture(server: ImageServer, ask: Ask, o: { signal: AbortSignal; onProgress(p: Progress): void }): Promise<Drawn>;
export async function readySource(bytes: Buffer, signal: AbortSignal): Promise<Buffer>;  // upright png or jpeg, or throws a sentence
```

Defaults: `images = { local: true, server: '~/models-image/stable-diffusion.cpp/app/sd-server', model: '~/models-image/qwen-image-2.1-omni' }`.

Server flags, in this order: `-l <tmp>/s.sock --diffusion-model diffusion-Q8_0.gguf --vae vae.safetensors --llm text-encoder-Q8_0.gguf --llm_vision vision-F16.gguf --lora-model-dir loras --params-backend te=disk,vae=disk --weight-residency-ttl 10 --mmap --log-level info` (files by absolute path in `images.model`). The folder is `mkdtemp` in `os.tmpdir()`, 0700; keep the socket path under 104 bytes. Nothing of the environment but `PATH`, `HOME`, `TMPDIR`. The last 2 KB of output are kept for the error, and never the prompt. Idle stop after 10 minutes. Kill the child on `process.on('exit')`.

API: `POST /sdcpp/v1/img_gen` → `{ id }`; `GET /sdcpp/v1/jobs/{id}` → `{ status, progress: { stage, completed, total, elapsed_ms }, preview: { b64_json }, result: { images: [{ b64_json }] }, error }`; `POST /sdcpp/v1/jobs/{id}/cancel`. Statuses `queued generating completed failed cancelled`. The full notes: `/private/tmp/claude-501/s/853082341493/scratchpad/sdapi.md`. Poll every 500 ms. A stop asks for cancel and, when it has not ended after 1 s, kills the server.

- [ ] **Step 1:** `test/fake-sd.ts`: an `http` server on a unix socket that plays the API above, records bodies, and can fail, hang or die; `ImageServer`'s `spawn` option returns a fake child that starts it.
- [ ] **Step 2: Failing tests** in `test/images-draw.test.ts`:
  - `requestBody` for quick and best equals the literal objects of the spec's table (deep equality, whole object), with the prompt `'--x "é"\n🦉 @no'` unchanged.
  - `sizeFor`: the three shapes; a 4032 × 3024 source gives 1184 × 896; a 3000 × 1000 source has both sides divisible by 32 and an area within 10% of 1024²; a 40 × 4000 source has no side below 256.
  - `pictureSize` of a PNG, a baseline JPEG and a progressive JPEG; undefined for a truncated one.
  - `readySource` turns a JPEG whose EXIF orientation is 6 (stub the converter), converts a WebP, and throws `That file is not a picture quail can read.` for text.
  - `drawPicture` reports starting, reading, `drawing` with step 3 of 8 and a preview, finishing, and gives the bytes; `secondsLeft` is absent before the second step and falls after it.
  - A stop during start, during step 3 and against a server that ignores cancel: rejects with an AbortError within 2 s and the child is gone in the last case.
  - A child that dies in the middle rejects with a message that has its last line and `Close other models or programs that use a lot of memory`, and the next `drawPicture` starts a new child.
  - A missing model folder rejects with a message naming the first missing file and `docs/guide/pictures.md`, and spawns nothing.
  - Two calls start one child; `stop()` and the idle time (fake timers) end it and remove its folder.
  - A reply that is no PNG by its magic bytes, or over `MAX_TOOL_IMAGE_BYTES`, is an error.
- [ ] **Step 3:** Run `npx vitest run test/images-draw.test.ts`; expected: fails on the missing modules.
- [ ] **Step 4:** Implement the three files and the config keys (`npm run parity` after).
- [ ] **Step 5:** Tests pass; `npm run check` green; commit `feat(images): draw a picture with a model on this Mac`.

### Task 2: The library and the queue

**Files:** Create `src/images/library.ts`, `src/images/pictures.ts`, `test/images-pictures.test.ts`. Modify `src/paths.ts` (`picturesDir`).

**Interfaces — consumes** Task 1. **Produces:**

```ts
// library.ts
export interface Picture { id: string; prompt: string; shape: Shape; quality: Quality; width: number; height: number; seed: number; at: number; ms: number; from?: string; hasSource?: true }
// `from`: the id of the library picture it was edited from. id: /^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/
export function savePicture(drawn: Drawn, ask: Ask, from?: string): Promise<Picture>;
export function listPictures(): Picture[];                                // newest first; an unreadable sidecar is skipped
export function readPicture(id: string, which: 'full' | 'thumb' | 'source'): Buffer | undefined;
export function picturePath(id: string): string | undefined;
export function removePicture(id: string): boolean;
// pictures.ts
export interface Wanted { prompt: string; shape: Shape; quality: Quality; source?: Buffer; from?: string; seed?: number }
export interface Job { id: string; prompt: string; quality: Quality; shape: Shape; state: 'waiting' | 'drawing' | 'done' | 'failed' | 'stopped'; progress?: Progress; error?: string; picture?: Picture }
export class Pictures {
  constructor(o: { config: Config; server?: ImageServer });
  draw(wanted: Wanted): { job: Job; done: Promise<Picture> };             // done rejects with the sentence, or an AbortError when stopped
  again(id: string): { job: Job; done: Promise<Picture> };                // same words and source, new seed
  stop(jobId: string): boolean;
  jobs(): Job[];                                                          // the one drawn now, those waiting, and the ended ones of the last hour
  watch(fn: () => void): () => void;
  close(): void;
}
export function picturesOf(config: Config): Pictures;                     // one per process
```

Files: `<id>.png`, `<id>.json`, `<id>.thumb.jpg` (longest side 512, from `sips` with a 10 s limit; absent is fine and `thumb` then gives the full picture), `<id>.source.png|jpg` for an edit. Written with `writePrivateFile`'s way (temp, rename), the sidecar last, so a picture is listed only when whole.

- [ ] **Step 1: Failing tests:** save, list, read and remove round trip with modes 0600 and 0700; ids with `/`, `..` or another shape read and remove nothing; a symlink in the folder is not followed; a broken sidecar is skipped; no sidecar field or PNG text chunk holds the prompt but `prompt`; three draws run one at a time in order; a stop of a waiting job, of the running one and just as it is saved (nothing left on disk, the next starts); a failure doesn't end the queue; a rejection nobody awaits is not an unhandled one; `again` uses a new seed and the same source; a watcher that throws stops nothing; an empty or blank prompt throws `Say what to draw.`
- [ ] **Step 2:** Run it, see it fail. **Step 3:** Implement. **Step 4:** `npm run check` green. **Step 5:** Commit `feat(images): keep every picture drawn here, and draw one at a time`.

### Task 3: `generate_image` draws here

**Files:** Modify `src/tools/imagegen.ts`, `test/imagegen.test.ts`, the fixtures `test/fixtures/tool-schemas.json` and `tool-treatment.json`. Create `src/tools/imagegenlocal.ts` if the file would pass 300 lines.

**Consumes** `drawsHere`, `picturesOf`, `readySource`, `picturePath`.

- The description becomes, everywhere: `Make a picture from a description and save it in the project. Only when the user asks for an image.` The schema stays.
- Drawn here: `risk` is `'safe'` and nothing is sent, so the `keptBack` check, `paidFor` and the OpenRouter key don't apply; `sendsOut` is false on that instance only. The name's registered traits stay the strict ones. `alwaysAsk` for a secret path and `ruleTarget` stay. It draws Square, Quick; saves to the library and with `saveToolImage`; reports `ctx.progress` as `Drawing, step 3 of 8`; and its output is `Saved the picture to <path>.`
- Plan mode keeps today's behaviour for it (refused or hidden), and an unattended run still runs none.

- [ ] **Step 1: Failing tests:** local on: a draw with no OpenRouter key works and the injected `fetch` is never called; a failed drawing gives its sentence and `fetch` is never called; a conversation that holds kept-back data can draw; stopping the turn stops the job; auto mode off asks nothing, a secret source still asks; the tool's JSON is identical for local on and off and for both platforms; local off: today's tests unchanged.
- [ ] **Step 2 to 5:** fail, implement, `npm run check`, commit `feat(images): quail draws the pictures you ask for on this Mac`.

### Task 4: `/image`

**Files:** Create `src/interaction/slash/image.ts`, `test/slash-image.test.ts`. Modify `src/interaction/commands.ts`, `src/interaction/slash/index.ts`, `src/interaction/slash/host.ts`, `src/ui/slash.ts`, `src/ui/turn.tsx`, `src/engine/host.ts`, `src/engine/protocol/events.ts` (with fixture and Swift), `src/interaction/reduce.ts`, `src/interaction/blocks.ts`; `npm run parity`.

**Interfaces — produces:**

```ts
export function parseImageArgs(args: string): { prompt: string; shape: Shape; quality: Quality; file?: string };
// CommandHost gains:
showDrawing?(jobId: string): void;   // a front end that draws the job itself, live; without it the command waits and says where the file is
// command.output gains an optional `drawing: string` (the job id), and the 'output' block the same
```

- Options are only read before the first word that is none: `--best`, `--portrait`, `--landscape`, `--square`. `--` ends them. The rest is the prompt with only its outer white space cut. The first `@path` in it that is an existing picture is the source and is cut out; `@"a b.png"` is allowed; any other `@` stays in the words.
- Descriptor: title `Draw a picture`, help `draw a picture on this Mac: /image [--best] [--portrait | --landscape] <what to draw>; @photo.png to edit one`, category `output`, args `text`, `atThisMachine: true`.
- No words: `Say what to draw: /image a barn owl in flight, at dusk`. In a browser: `Pictures are drawn in the Quail app or the terminal, on the Mac.` Not a Mac, or `images.local` off: say which.
- A path a `read_file` deny rule covers is refused; it is the owner's own command, so a secret path doesn't ask.
- Terminal: `working('drawing', …)` with the label `Drawing` and step progress behind it, Esc stops; then `say` with the file as a link and `The chat model hasn’t seen this picture or its description.` In the app: `showDrawing(job.id)` at once and the conversation stays free.
- The line typed is not sent to the model, stored in the conversation or its title. It may be in the prompt history as every command is.

- [ ] **Step 1: Failing tests:** the parser for each rule and the Review Focus prompt; the session's messages, saved file and title are the same before and after; the browser, no-Mac and off refusals start nothing; Esc stops the job; a failure is an error notice with its sentence; the engine sends `command.output` with `drawing` and stays idle; a deny rule refuses.
- [ ] **Step 2 to 5:** fail, implement, `npm run check`, commit `feat(images): /image draws a picture in your own words`.

### Task 5: The protocol and the hub

**Files:** Create `src/engine/pictures.ts`, `test/engine-pictures.test.ts`. Modify `src/engine/protocol/{version,intents,results,frames}.ts`, `src/engine/hub.ts`, `src/engine/host.ts` (the stdio helper refuses them, as `assistant.*`), `docs/desktop/helper.md`, `macos/QuailProtocol/…`, fixtures under `test/fixtures/desktop/v1/frames/valid/`.

**Interfaces — produces** (protocol 1.35, capability `pictures`, hub only, offered when `drawsHere`):

```ts
'pictures.list'   {} → { pictures: Picture[]; jobs: JobView[]; missing: string[] }
'pictures.draw'   { prompt: string(1..8000); shape; quality; from?: { picture: string } | { image: string /* base64 */ } } → { jobId: string }
'pictures.again'  { id } → { jobId }
'pictures.stop'   { jobId } → { stopped: boolean }
'pictures.remove' { id } → { removed: boolean }
'pictures.read'   { id, which: 'full' | 'thumb' } → { imageId, bytes, mime }, then the bytes as one binary message (image.read's way)
frame { kind: 'pictures', jobs: JobView[] }   // JobView = Job without `picture`'s bytes; the preview only on the one being drawn
```

- `draw`, `again` and `remove` are `ONCE_METHODS`. Every method and the frame are for `client.operator === true` only; others get `untrusted` and never the frame. The frame goes out at most every 500 ms, always for a job's end.
- `closeAll` closes the pictures. A page's going away stops nothing.

- [ ] **Step 1: Failing tests:** each method against a hub with a fake `Pictures`; a browser client gets `untrusted` for each and no frame; the same `pictures.draw` twice under one request id draws once; a client that attaches in the middle lists the running job; `pictures.read` of an unknown id is `notFound`; a list of 2,000 pictures stays under `MAX_FRAME_BYTES` (newest kept); the helper refuses them.
- [ ] **Step 2 to 5:** fail, implement, `npm run check` and the Swift protocol tests, commit `feat(engine): the app can ask for pictures, watch one being drawn and keep them`.

### Task 6: The Pictures page, and a drawing in a conversation

**Files:** Create `web/src/pictures.ts` (state, queue words, time left), `web/src/views/Pictures.tsx`, `web/src/views/Drawing.tsx`, `test/web-pictures.test.ts`, `test/web-pictures-page.test.tsx` (follow the names of the neighbours). Modify `web/src/router.ts`, `web/src/sidebar.ts`, `web/src/views/Shell.tsx`, `web/src/app.css`, `web/src/astryx.css` (`--quail-page-pictures: light-dark(#9a4b2c, #d08a63)`), `web/src/icons.ts`, `web/src/views/Transcript.tsx`, `web/src/connection.ts`, `web/src/late.ts`, the electron menu if it lists pages, `test/parity`.

**Consumes** Task 5's methods and frame and `drawing` on the output block.

Follow the mockup and the rules of `web/src/astryx.css`. Copy, exactly: heading `Pictures`; field label `Describe a picture`; `Add a picture to edit`; `Square` `Portrait` `Landscape`; `Quick, about 1 minute` `Best, about 6 minutes`; `Draw`; `Starting the image model` / `Reading your description` / `Step 3 of 8, about 40 seconds left` / `Finishing`; `Waiting for the one before it`; `Stop`; empty: `Nothing drawn yet. Describe a picture above; it is drawn on this Mac and stays here.`; delete: `Delete this picture? It can’t be brought back.`; under a conversation's drawing `The chat model hasn’t seen this picture or its description.` with `Edit`, `Draw again`, `Show in Pictures`.

- The page and its row are shown only in the Mac app (as the scheduled questions are) and with the `pictures` capability; `/pictures` elsewhere is notFound. With `missing` files the box is replaced by what is missing and where the guide is.
- ⌘↵ draws; the words stay in the box after it, selected, so a change is quick. The shape is hidden while a picture to edit is there. A picture dropped or pasted anywhere on the page becomes the one to edit, shrunk to 1024² points by `attachment.ts`'s export.
- Tiles load `thumb` when they come near the view (IntersectionObserver), and hold their place by `width` and `height`. Every tile is a button named by its words. The step is said politely to a screen reader at the start, the half and the end, not each step. No motion under Reduce Motion.
- Opened: the picture large with the panel of the mockup; Save as… downloads `<first six words>.png`; Copy puts a PNG on the clipboard; ← and → go to the next one, Esc closes and gives the focus back.

- [ ] **Step 1: Failing tests:** the queue and time words; the page's states (missing, empty, drawing, waiting, failed, stopped); capability and app gating; draw sends the words unchanged; a frame updates the bar and an ended job loads the new tile; a conversation's `drawing` shows progress, then the picture, then `This picture was deleted.`; style-rule tests cover the new colour's contrast.
- [ ] **Step 2 to 5:** fail, implement, `npm run check` and `npm run build`, commit `feat(app): a Pictures page, and /image drawn in the conversation`.

### Task 7: Doctor, docs and the live trial (the lead)

- [ ] `src/doctor/pictures.ts` with a test: ok with the model's name, a warning naming the first missing file, nothing when off or not a Mac.
- [ ] `docs/guide/pictures.md` (what it does, the six files with sources and sizes, the settings, the licence), README's Images part and config table, CHANGELOG.
- [ ] Live, from the worktree, isolated as the trial notes say (temp HOME, spare `[local] port`): `/image` in the terminal, an edit of a photo, Best once in full, Stop, `generate_image` by asking, the page in the app in light and dark, quit in the middle (no `sd-server` left), and the chat model answering during and after a drawing.
- [ ] A last whole-branch review, then land on `main` with a green check. Pushing waits for the owner.
