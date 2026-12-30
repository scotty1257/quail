# Watch me once

For whoever builds it. It stands on `01-core.md` ("the core"); numbers like (core 5.3) point there. Code references are to
`<repo>` at `31be8a9c`. The owner is "the owner" or "they".

## 0. In short

The owner does a task once on their Mac while quail watches. Code turns what it saw into a small program: steps, the
inputs that change each time, what must be true after each step, and which steps send something. The owner answers a few
questions, tries it once with quail doing the work, and keeps it. From then on they type `/send-my-timesheet 38 hours for
Acme` in a chat, read a card, say yes, and watch it happen.

Six decisions carry the rest:

1. **Code compiles, no model.** The same recording always gives the same program. A model does one thing in this
   version: it reads the inputs out of the owner's own words when they type the skill's name.
2. **Every run is a card** (core 5), answered by the owner each time. No standing yes, no set time, no mission.
3. **What quail doesn't know to be harmless counts as sending.** A button is harmless for a reason code can name, or
   because the owner said so. Everything else stops a try, is read back first, and needs a sign that it worked.
4. **Unsure means stop.** Quail presses an element only when it agrees with what was shown and leads the next one
   clearly.
5. **What was sent is counted in the database, in the same write that says it worked.** Every sentence about a stop or a
   crash is made from that count.
6. **The recorder only reads.** It is `quail-sense`'s job `demo` (core 15). The hands are the screen helper quail has
   today, and no file with code that acts is compiled into `quail-sense`.

**Built now**: show it, keep it, ask for it in a chat, all from the terminal. **Not now** (15): the page and the panel,
repairing a skill, set times, missions, standing yeses, quail's own tools after the last step, the model's pass,
listening, pictures. They wait until `taught_runs` shows one skill used ten times, and the owner asks for them by name
(core 20.1).

**Before any of it**: item 0 (14), a throwaway recorder on two sites the owner really uses. If it fails there, nothing
below is worth building.

### 0.1 What was run, and what nobody has tried

In `<prototypes>/watch-2/`, with no owner data, no permission asked and nothing
clicked. Its TypeScript (1,750 lines: `scene`, `values`, `program`, `risk`, `match`, `compile`, `edit`, `replay`,
`words`) is the first version of the files of the same name in `src/teach/`: take it from there. It type-checks under
strict settings. It isn't formatted by Biome yet.

| Run | Result |
|---|---|
| `node --test watch.test.mjs store.test.mjs` | 35 tests pass. The made-up Mac refuses what the real helper refuses: an element of any scene but the last, a key for an app that isn't in front |
| the same, with a child process killed by `SIGKILL` before the note, after it, after the press, after the sign; in a single send and at row 5 of 12 | what the row says afterwards is true each time |
| `node mutants.mjs`: 35 conditions taken out or turned round one at a time | a test fails for every one |
| `node sim.mjs`: `find()` on 4,000 random windows for each kind of change | below |
| `node perf.mjs`: `find()` in a window of 1,471 elements | 7 to 10 ms. The version before took 5.4 s, so on a big page it could never have run |
| `swiftc -typecheck` of `elements`, `state`, `hands` with today's `helper.swift`; of `elements`, `demo` | no errors. **None of it was ever run** |

| The window since the demonstration | Right | Stops and says so | Presses something else |
|---|---|---|---|
| the same, or everything moved | 98.5% | 1.5% | 0% |
| all ids different | 89.7% | 9.8% | 0.6% |
| one word added to the button | 16.4% | 83.3% | 0.3% |
| renamed, same id | 25.0% | 74.1% | 1.0% |
| the button taken away | | 98.2% | 1.8% |
| taken away or renamed, and the step sends | | 99.4% | 0.6% |

A renamed button is now taken only when its new words are known to be harmless, so quail stops more often than the first
version did. The windows are made of 38 words, so many things in them look alike. The numbers compare rules; they promise
nothing about real apps. **Not tried, needs the owner at the Mac**: everything in 12.

## 1. What the owner sees

### 1.1 Showing it

```
$ quail assistant teach "Send my timesheet"
Quail watches from now on. Do the task once, the way you usually do, then come back here and press Enter.
It keeps the buttons you press and what you fill in, on this Mac. It leaves out passwords, System Settings, password
managers and terminals. Don't use a private window: quail can't always tell one.
ctrl+c throws it away.
  0:42 · 5 steps
```

A missing permission is said first, and nothing starts: `Quail Sense needs Accessibility, to see which button you press.`
· `Quail Sense needs Input Monitoring, to notice clicks and Return.` · `Quail needs Accessibility, to do the task for you
later.` Each with `Open System Settings now? [y/N]`. While it watches, the menu bar has the recording glyph
(`noteRecording('demonstration', true)`, core 11).

### 1.2 The review

```
send-my-timesheet · draft
  1. Open https://time.example.com/time in Safari
  2. Press “New entry”
  3. Write “<client>” in “Client”
  4. Write “<hours>” in “Hours”
  5. Write “<week_ending>” in “Week ending”
  6. Press “Submit”. This can’t be taken back
It may only be in Safari, at time.example.com.
It needs each time: client, like “Acme” · hours, like “40” · week_ending, a date

1 of 1. “Week ending” was Friday 25 December. What is it usually?
  1 today   2 friday this week   3 ask me each time   > 2

Try it now? It stops before “Submit”. [y/N]
```

The questions, with the most costly first (5.4):

- `Step 6: does “Save” send, save or change anything?` **Yes** · **No, it only shows something** · **It costs money or
  deletes something**
- `What shows that “Submit” worked?` with the texts that came after it · **Nothing. Ask me after each time**
- `Is 03/04/2026 Friday 3 April or Wednesday 4 March?`
- `“Client” and “Bill to” were both “Acme”. Are they always the same?` **Yes** · **No**
- what a date usually is

### 1.3 Trying it

A try asks for the inputs and shows the card (core 16.5). It stops before the first step that sends, always:

```
Try: Send my timesheet, in Safari
  client        Birch
  hours         32
  week_ending   Friday 1 January 2027
  Uses          Safari, at time.example.com
  1. Open https://time.example.com/time in Safari
  …
  5. Write “01/01/2027” in “Week ending”
  It stops before: Press “Submit”.
Quail asks because: it uses your mouse and keyboard.
Do it? [y/N] y
Quail starts in 3 seconds. Touch the mouse or a key to stop it.
Send my timesheet: 5 steps in Safari. It stopped before “Submit”.
Look at it in Safari. Press “Submit” now? [y/N]   Keep it? [y/N]
```

At that point it has found “Submit” and read every field back, so a field quail can't read is known now and not on
Friday. **Press “Submit” now** makes a second card with what the form holds. **Keep it**: `Kept. Type
/send-my-timesheet in a chat.`

### 1.4 Using it

In a chat on this Mac: `/send-my-timesheet 38 hours for Acme, this week`. The card shows all six steps with the values,
`Quail asks because: it presses something that can't be taken back.` After **yes**: `Send my timesheet: 6 steps in Safari.
“Submit” went through. “Timesheet sent” was there afterwards.`

### 1.5 When the page changes

`Quail can’t find “New entry” any more, so it stopped at step 2. Nothing was sent. Show it again: quail assistant teach
"Send my timesheet".` Repairing one step is in LATER.

## 2. Files

```
src/teach/      scene.ts values.ts program.ts risk.ts match.ts compile.ts edit.ts replay.ts words.ts    pure
                draft.ts       skillDraft(): what a run would do, for ToolDef.effect
                screenuse.ts   the one screen lock; stopping a run
                mac.ts         Hands over the screen helper
                record.ts      startDemo(): the recorder's side
                shelf.ts       keeping, throwing away, turning off, forgetting
                ask.ts         inputs from the owner's words
src/store/      teach.ts       TAUGHT_SCHEMA and every query on its tables
src/autonomy/perform/  skill.ts        the performer of skill.run and skill.finish
src/tools/assistant/   run-skill.ts    in no model's tool set; the desk reads a saved row with it
src/sense/      demo.ts        zod schemas of the job; swift/Demo.swift
src/screen/     elements.swift         reads; compiled into both helpers
                hands.swift state.swift   act, and look at the Mac; the screen helper only
src/cli/        teach.ts       quail assistant teach, quail assistant taught
src/interaction/slash/  taught.ts      /<skill>
```

Cases for `test/layering.test.ts`: the first line imports only its own files, zod and the pure files of `src/autonomy/`.
`mac.ts` is imported only by `perform/skill.ts`. `shelf.ts` only by `src/cli/teach.ts`, so no tool, no chat and no
session can keep a skill. `src/teach/**` imports no Ink, React, `src/ui`, `src/cli`, `src/engine` or `electron`.

CLAUDE.md's fail-closed list gains `src/teach/{risk,match,compile,edit,replay,draft,mac,shelf}.ts` and
`src/screen/*.swift`.

## 3. The program

`src/teach/program.ts`. It lives in `taught_versions.program` and nowhere else; what doesn't parse is not run.

```ts

const word = z.string().max(400);
const stepId = z.string().regex(/^s\d{1,3}$/);
const part = z.union([
  z.string().max(4000),
  z.strictObject({ input: z.string(), as: z.string().max(24).optional() }),
  z.strictObject({ column: z.string() }),
  z.strictObject({ read: z.string() }),
]);
export const textSchema = z.array(part).max(20);

/** How to find an element again, weeks later, when the window looks different. */
export const targetSchema = z.strictObject({
  role: word,
  name: textSchema.optional(),
  id: word.optional(),
  /** The path of a link, with what changes taken out. */
  path: word.optional(),
  /** The named things it is in, nearest first: "AXGroup client". */
  inside: z.array(word).max(4),
  /** The texts next to it, nearest first. */
  near: z.array(word).max(4),
  /** The texts of its row that say which row it is. */
  row: z.array(textSchema).max(3).optional(),
  /** How many others in that window had the same words. */
  twins: z.number().int().min(0),
  /** Where its middle was, as a share of the window. */
  spot: z.tuple([z.number(), z.number()]),
});
export type Target = z.infer<typeof targetSchema>;

/** What must be true after a step. All of it, but of `sees` one is enough. */
export const checkSchema = z.strictObject({
  site: word.optional(),
  path: word.optional(),
  title: textSchema.optional(),
  sees: z.array(textSchema).max(3).optional(),
  /** Its own words are gone: the sheet closed. */
  gone: z.array(textSchema).max(3).optional(),
});
export type Check = z.infer<typeof checkSchema>;

/** `unclear`: nothing says that it is harmless. Until the owner has said, it is treated as one that sends. */
export const RISKS = ['none', 'unclear', 'commit', 'pay', 'delete', 'secret'] as const;
export type Risk = (typeof RISKS)[number];

/** How quail knows that a step that sends has worked: the page's path changed, the form is gone, or the owner's text. */
export const PROOFS = ['path', 'form', 'text'] as const;

const stepBase = {
  id: stepId,
  /** The app it happens in, by bundle id. */
  app: word,
  /** The address it happens at, in a browser. */
  site: word.optional(),
  after: checkSchema,
  risk: z.enum(RISKS),
  /** The events of the demonstration it was made from. */
  from: z.array(z.number().int()),
};
const sending = {
  /** For a step that sends: the `set` steps whose fields stood in the window. Each is read again before it. */
  form: z.array(stepId).max(60).optional(),
  proof: z.enum(PROOFS).optional(),
};
export const stepSchema = z.discriminatedUnion('do', [
  z.strictObject({ ...stepBase, do: z.literal('open'), url: textSchema.optional() }),
  z.strictObject({
    ...stepBase,
    ...sending,
    do: z.literal('press'),
    target: targetSchema,
    count: z.literal(2).optional(),
    /** Skipped when it isn't there: a cookie notice, a tip. */
    optional: z.literal(true).optional(),
  }),
  z.strictObject({ ...stepBase, ...sending, do: z.literal('set'), target: targetSchema, value: textSchema }),
  z.strictObject({ ...stepBase, ...sending, do: z.literal('menu'), path: z.array(word).min(1).max(5) }),
  z.strictObject({ ...stepBase, ...sending, do: z.literal('key'), combo: z.string().max(40), target: targetSchema.optional() }),
  z.strictObject({ ...stepBase, do: z.literal('read'), target: targetSchema, as: z.string() }),
  /** The owner's own: a password, a payment, deleting, a drag. Quail waits for it, or ends there. */
  z.strictObject({ ...stepBase, do: z.literal('hand'), say: z.string().max(300), ends: z.literal(true).optional() }),
]);
export type Step = z.infer<typeof stepSchema>;

export const inputSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  label: z.string().max(80),
  kind: z.enum(['text', 'number', 'date', 'choice', 'table']),
  /** What was typed in the demonstration. Shown as an example and never used as a value. */
  example: z.string().max(4000),
  /** What is used when the owner doesn't say. The owner sets it. */
  usual: z.union([z.strictObject({ is: z.string().max(4000) }), z.strictObject({ day: z.enum(DAY_RULES) })]).optional(),
  columns: z.array(z.string().max(40)).max(12).optional(),
});
export type Input = z.infer<typeof inputSchema>;

export const loopSchema = z.strictObject({
  id: z.string().regex(/^l\d{1,2}$/),
  /** The first and last step done again for each row of a table the owner gives. */
  first: stepId,
  last: stepId,
  over: z.string(),
});
export type Loop = z.infer<typeof loopSchema>;

export const programSchema = z.strictObject({
  v: z.literal(1),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  goal: z.string().max(200),
  inputs: z.array(inputSchema).max(24),
  /** The only apps and sites it may be in. Made by code from the steps. */
  apps: z.array(word).max(8),
  sites: z.array(word).max(8),
  steps: z.array(stepSchema).max(60),
  loops: z.array(loopSchema).max(3),
}); // and the checks below, in superRefine
```

The schema also refuses: steps out of order; a step outside `apps` and `sites`; `pay`, `delete` or `secret` on anything
but a `hand` step; a step that sends without a `form`; `optional` on a press that isn't `none`; a `form` that names a step
that doesn't fill in a field before it; an input, a column or a read value that doesn't exist where it is used.

- **`isSending(step)`** is `risk` `unclear` or `commit`. Everything below that says "a step that sends" means this.
- **A recorded value is never a default.** `example` is shown in grey and is in no request to run.
- There is no "it worked" for the whole program: the last step's own check is it.
- `hashOf(program)` is the sha256 of `canonical()` (core 4.4) of the program with every `example` emptied.
  `skillScope(name, hash)` = `skill:<name>#<first 12 characters>`.

`src/teach/scene.ts` has what both Swift programs print for a window: `El` (`n`, `up`, `role`, `sub?`, `id?`, `name?`,
`label?`, `hint?`, `value?`, `url?`, `at`, `off?`, `focus?`, `secret?`, `can?`) and `Scene` (`app`, `window { id, title,
sheet? }`, `url?`, `els`, `cut?`), as in the prototype. Swift only reports; TypeScript describes and compares, so what
was shown and what is there now go through the same tested code. `sceneSchema` refuses an element whose `up` isn't
smaller than its `n`, since a circle would never end. What is looked up again and again about one scene is worked out
once (`indexOf`, a `WeakMap`).

`values.ts`: `fillIn(text, known)` gives the text or the name of what is missing. Dates are `YYYY-MM-DD` everywhere but
on the screen. `readDate` gives every reading of a text as a date within 400 days. `dayFor(rule, today)` works out
`friday-this-week` and the others. New: **`sameValue(typed, has, day)`**, whether a page still holds what was typed though
it writes it another way: the same letters without regard to case and spaces, the same number (32 and 32.00), the same
date, the same digits of a phone number; and only when what was typed can be read in one way. `1,240` and `1.24` are not
the same.

## 4. Recording

### 4.1 `src/teach/record.ts`

```ts
export interface DemoRecorder {
  readonly id: string;
  /** Stops watching. `keep`: compiles it and gives the draft's name; else deletes everything it kept. */
  finish(keep: boolean): Promise<{ skill?: string; text: string }>;
}
export async function startDemo(
  config: Config,
  o: { goal: string; name?: string; onSteps(n: number): void },
): Promise<DemoRecorder | { problem: string }>;
```

In this order: `assistant.on` and `assistant.demonstrations`; a Mac; `readState().running`; `quail-sense status` for the
permissions; `takeScreen('watching')` (4.3); the folder `<dataDir>/demos/<uuid>` (0700, `demosDir()`); the `taught_demos`
row; `StartSense('demo', …)`; `noteRecording`. Each event is checked with zod and written as a line of `events.jsonl`
(0600). It ends by itself after 10 minutes, 300 acts, or a pause of the assistant; what was seen so far is compiled.

After **Enter** it goes on reading scenes until 8 seconds after the last act: the sign that the last press worked often
comes late.

The name is the goal in lower case with `-` between words, or `--name`. A name that a built-in command, a custom command or
an ordinary skill has gets `-2`. The name of a taught skill makes the next version of it, a draft; the version that is on
goes on working until the new one is kept. With a draft open already: `You have changes to send-my-timesheet you haven’t
kept. Keep them, or throw them away: quail assistant taught send-my-timesheet drop.`

A recording that a crash cut off is compiled from its lines at the next
`quail assistant taught`, with the note `Quail stopped while it was watching. This is what it had.`

Never recorded, dropped inside the helper: `NEVER` (`risk.ts`: System Settings, Passwords, Keychain Access, the sign-in
panels, 1Password, Bitwarden, LastPass, Enpass, KeePassXC, quail itself), the terminals and editors of `COMMAND_APPS`
(`src/tools/screen.ts:177`, exported for this), and private windows as far as quail can tell. Time in one is a `skipped`
event with the app's name alone.

**Kept**: `events.jsonl` until the skill is kept or thrown away, and at most 7 days. `trimDemos(now)` deletes what is
over; the keeper's daily work calls it (13), and so does each `quail assistant teach` and `taught`. No pictures and no
sound are made.

### 4.2 The job `demo`

```ts
// src/sense/demo.ts, each with a strict zod schema and a line in test/fixtures/sense/demo.ndjson
type Configure =
  | { mode: 'watch'; skip: string[]; most: 600 }
  /** For a run: tells only that the owner touched something, never what. */
  | { mode: 'guard' };
type Told =
  | { on: 'scene'; data: { id: number; scene: Scene } }
  | { on: 'click'; data: { scene: number; n: number; count: 1 | 2 } }
  | { on: 'fill'; data: { scene: number; n: number; was: string; value: string } }
  | { on: 'key'; data: { scene: number; n?: number; combo: string } }
  | { on: 'menu'; data: { scene: number; path: string[] } }
  | { on: 'copy'; data: { scene: number; n?: number; text: string } }
  | { on: 'secret'; data: { scene: number; n: number } }
  | { on: 'other'; data: { scene: number; what: 'drag' | 'right-click' } }
  | { on: 'skipped'; data: { app: string } }
  | { on: 'touched'; data: { what: 'pointer' | 'key' } }; // at most one a second
```

How `Demo.swift` works (`watch-2/swift/demo.swift` has the tap, the hit test and the observer, type-checked):

1. A listen-only `CGEventTap` on a thread of its own copies numbers and returns; accessibility work is on a queue. macOS
   switches a slow tap off: it is switched on again, and a gap of more than 2 s is a `skipped` event.
2. **A scene** is the front window read breadth first (`readScene`, at most 1,500 elements, 2 s). One is read when the
   front window, its address or a sheet changes, after every act once no notice came for 300 ms (at the latest after 4
   s), and after a press again at 1, 3 and 8 s, or until the next act. The compiler uses the last one before the next act.
3. **A click**: the element under the pointer is looked up when the pointer rests for 80 ms and again on mouse-down. It
   climbs to the nearest element that can be pressed or set, and is found among the kept elements with `CFEqual`; one that
   isn't there (a menu that just opened) makes a new scene first.
4. **What was typed** is the value of the field, not the keys: read when the keyboard goes to another field, on the next
   act, or after 800 ms without a change. A choice in a pop-up button is a `fill` of that button.
5. **Keys** are told only with cmd or ctrl, or Return, Tab, Escape, and Space when the keyboard is on something that isn't
   a text field, since Space presses a button. While `IsSecureEventInputEnabled()` or in an `AXSecureTextField` nothing is
   told but one `secret`.
6. **cmd+C** gives the selected text (`AXSelectedText`, 4,000 characters). The clipboard is never read.
7. Events with quail's mark (`eventSourceUserData` = `quailMark`) are left out.

It sets no attribute in any app. Chrome and Electron apps show their whole tree only when asked: the engine asks through
the **screen helper** (`expose`, 6.1) when such an app comes to the front, and takes it back at the end.

### 4.3 One at a time: `src/teach/screenuse.ts`

```ts
/** The screen lock, `<stateDir>/screen-<dbName()>.lock`, held while quail watches or uses the screen (takeLock, core 12.2). */
export function takeScreen(what: 'watching' | 'using'): { signal: AbortSignal; release(): void } | undefined;
/** ctrl+c, `quail assistant taught stop`, a pause: aborts the signal of whoever holds it, in this process or another. */
export function stopScreen(): void;
```

Taken already: `Quail is already using the screen.` From another process, `stopScreen` writes `stop` beside the lock,
which the holder looks for before every act.

## 5. The compiler

### 5.1 `compile(demo, name): Compiled`

`Compiled` is `{ program, asks: Ask[], notes: string[], came }`; an `Ask` is `{ id, text, choices: { say, edit: Edit
}[] }`; `came` has, for each step that sends, the texts that came after it. In this order:

1. **Leave out what says nothing**: a click only to get into a field, Tab, `cmd+z` with the field it took back, a click on
   empty ground, and a field's value when the same field is filled in again before anything but other fields was touched.
   So a field that was corrected is one step and one input.
2. **Steps.** Typing in the address bar and Return is `open`, with the address it landed on without its query. Another
   app or site in front is `open`; coming back to a window that was open is `open` without an address, since opening it
   again would empty its form. The rest are `press`, `set`, `menu`, `key`.
3. **What must be true after** (`changeOf`), from the window as it was just before the owner's next act: the site; the
   path when it changed, with everything that has a digit in it as `*`; the title; up to three texts that came; the
   button's own words when they went. Texts with a clock time are left out.
4. **What sends** (5.2), and for each step that does its form and its sign (5.3).
5. **Copied values**: a text that was copied and later stands in a field becomes a `read` step, not an input.
6. **Loops** (`repeats`): the same steps on controls with the same names, done at least twice, with something that
   changes: the row, or what was filled in. Two buttons with different names are never one step. The folded step has the
   strictest risk of all its rows. A loop runs over a table the owner gives. One row shown and a goal with each, every or
   all gives the note `You did this for one row. Show it for two rows, and quail does it for a list you give.`
7. **Inputs**: every field that was filled in has an input of its own, also when two held the same: a week of 8 hours a
   day is five numbers. Two equal texts of four letters or more become a question. Places that only *show* a value (a row,
   a text that came after) take the input of the field filled in last before them. A link the goal names and the owner
   pressed ("Open the Acme project") is an input too, only when it is harmless (6.3).

### 5.2 What sends

```ts
export const RISKS = ['none', 'unclear', 'commit', 'pay', 'delete', 'secret'] as const;
```

`riskOfWords(words)` (`risk.ts`, English and German): words for paying, deleting and sending; then a short list of first
words that only move about (`next`, `continue`, `back`, `new`, `open`, `show`, `view`, `search`, `filter`, `weiter`,
`zurück`, `öffnen` …) is `none`. **Any other word, any other language, and no word at all is `unclear`.** The lists only
make the question better: a wrong gap in them costs the owner one answer.

| Act | `none` only when | Otherwise |
|---|---|---|
| Press, nothing filled in before it | its words are on the harmless list; a tab, disclosure, pop-up or menu button; a row or cell clicked once; a link that led to its own address | `unclear`, or what its words say |
| Press, something filled in since the last step known to send | a tab, disclosure, pop-up or menu button; **Next** or **Continue** with fields after it that weren't there before | the same, whatever the page did |
| cmd or ctrl with a key | it is one of: a c x v z shift+z f g l n t, the arrows, ctrl+tab, escape | `unclear`. So Mail's cmd+shift+D and cmd+S are |
| Return in a field | a search or address field | `commit` |
| Return or Space elsewhere | as a press | as a press |
| A menu item | its words are on the harmless list | `unclear` |
| Any of these | no text such as "saved", "sent" or "gespeichert" came after it | at least `unclear` |

This is the same in web pages and in apps. `unclear` counts as sending in every rule until the owner has answered. Only
the owner unmarks; `pay` and `delete` can't be unmarked. They become a `hand` step that ends the program, and what came
after is left out with a note. `secret` is a `hand` step quail waits at. A drag or a right-click is a `hand` step too.

### 5.3 The form and the sign of a step that sends

- **`form`**: the `set` steps whose fields stood in the window when it was pressed in the demonstration. Exactly these are
  read back before it. A field on an earlier page isn't among them, and the card says so: `Quail can’t read back “Client”
  before “Submit”: it isn’t on the same page.`
- **`proof`**: how quail knows that it worked. `path`: the page's path changed. `form`: its fields were gone and something
  steady had come. `text`: a text the owner picked. Nothing else counts; that the site is still the same shows nothing.
  Without a proof the review asks `What shows that “Submit” worked?`. The answer **Nothing. Ask me after each time** keeps
  it without one, and each run then ends in `Quail pressed “Submit”. Nothing tells it whether that worked. Look yourself,
  then say.`

### 5.4 Edits: `src/teach/edit.ts`

```ts
export type Edit =
  | { do: 'about'; text: string }                                  // at most 100 characters, no web address
  | { do: 'label'; input: string; label: string }
  | { do: 'usual'; input: string; is?: string; day?: DayRule }     // neither: nothing is usual
  | { do: 'date'; input: string; form: string }
  | { do: 'join'; input: string; with: string }                    // two fields that always hold the same
  | { do: 'cut'; step: string }
  | { do: 'mark'; step: string }                                   // it sends; asks for its sign when it has none
  | { do: 'unmark'; step: string }                                 // it only shows something
  | { do: 'mine'; step: string }                                   // it costs money or deletes: the program ends there
  | { do: 'sign'; step: string; text?: string }                    // absent: nothing shows it
  | { do: 'optional'; step: string; on: boolean };                 // only a press with risk none
export function applyEdit(d: Drafted, e: Edit): Drafted | { problem: string };
```

`Drafted` is `Compiled` and `about`, which code makes from the goal. A `sign` must be a text from `came`. After each edit
the steps are numbered anew, inputs nobody uses go, and the program is parsed again. The questions come in this order:
what sends, what shows it, dates, equal texts, what is usual.

## 6. Doing it again

### 6.1 The hands

The screen helper (`src/screen/helper.swift`) gets six commands. All but `state` refuse quail's own terminal as today, and
every event they post carries `quailMark`, so the guard doesn't take them for the owner's:

| Command | Does |
|---|---|
| `scene --pid P [--most 1500]` | the front window as a `Scene`, and a snapshot like `tree`'s. `press` and `set` take only an element of the newest snapshot, as today (`helper.swift:480`) |
| `set --element N --snapshot S --text T` | a plain field: `AXValue`. In a web page: focus, select all, then typing, so the page's own code notices. A pop-up button: opens it and presses the item with that name. Prints what the field then holds |
| `menu --pid P --bundle B --path '["File","Export…"]'` | finds the item in the menu bar and presses it, without opening the menus |
| `open --bundle B [--url U]` | opens the app, or the address in it; `http` and `https` alone |
| `expose --pid P --on 1` | sets or takes back `AXManualAccessibility` or `AXEnhancedUserInterface` |
| `state` | `{ locked, idle }`; needs no permission |

Which file holds what matters, because `quail-sense` must not be able to act (core I14, recall R9):

| File | Has | Compiled into |
|---|---|---|
| `src/screen/elements.swift` | `readElement`, `readScene`, `quailMark` | both helpers |
| `src/screen/hands.swift` | `setValue`, `pickMenu`, `openIn` | the screen helper |
| `src/screen/state.swift` | `macState` | the screen helper |
| `src/screen/helper.swift` | what it has today, and the top-level code | the screen helper |

`scripts/build.mjs:54` writes `dist/screen-helper.swift` as `elements`, `hands`, `state` and `helper` one after another;
`helperSourcePath()` does the same in a checkout, into a temp file, and the cache name is the hash of all four.
`sense-build.mjs` compiles `src/sense/swift/*.swift` and `elements.swift` alone. The tests that read `helper.swift` as
text (`keyCodes`, `modifierFlags`, `frameTolerance`, `protectedPids`) keep working, since those stay in it.

`src/teach/mac.ts` is `Hands` over `runScreen`. `ScreenError` with the code `gone`, `focus`, `self`, `usage` or
`unsupported` becomes `NotActed`, since the helper gives these before it acts. Every other error, a timeout too, stays
what it is: it may have happened.

### 6.2 `replay(o)`: `src/teach/replay.ts`

```ts
/** Thrown by Hands when the helper refused before it did anything. */
export class NotActed extends Error {}

export interface Hands {
  open(app: string, url: string | undefined): Promise<void>;
  /** Brings an app that runs to the front, and touches nothing in it. */
  front(app: string): Promise<void>;
  /** The front window of the app, as it is now. Every scene but the last one looked at is out of date. */
  look(app: string): Promise<Scene | undefined>;
  press(scene: Scene, n: number, count: 1 | 2): Promise<void>;
  /** Sets a field and gives back what it then holds. */
  set(scene: Scene, n: number, text: string): Promise<string>;
  menu(app: string, path: readonly string[]): Promise<void>;
  key(app: string, combo: string): Promise<void>;
}

/** One step of a run: a program's steps with its loops written out. `row` counts from 1. */
export interface Move { readonly step: Step; readonly row?: number; readonly cells?: { readonly [column: string]: string } }
export function movesOf(p: Program, tables: Tables): Move[];
/** Where the first move that sends stands: a try goes as far as this. */
export const firstSending: (moves: readonly Move[]) => number;

/** A field quail filled in: by which move, what it typed, and how the page showed it when it was last read. */
export interface Filled { readonly at: number; readonly text: string; readonly shows: string }
/** What a run leaves, whether it ended or stopped. A run that goes on from it starts with this. */
export interface Left {
  /** The move it would do next. */
  readonly at: number;
  /** How many moves that send were seen to work. */
  readonly sent: number;
  /** One that sends had begun and nothing showed that it worked. */
  readonly began: boolean;
  readonly read: { readonly [name: string]: string };
  readonly form: readonly Filled[];
  readonly skipped: readonly number[];
}
export type Ran = Left & ({ ok: true; ends?: string; saw?: string } | { ok: false; stop: Stop });

export interface ReplayOptions {
  readonly program: Program;
  readonly inputs: { readonly [name: string]: string };
  readonly tables: Tables;
  /** Where it goes on: what an earlier run of the same version and inputs left. Absent: from the beginning. */
  readonly left?: Pick<Left, 'at' | 'read' | 'form'>;
  /** The move it stops before, once it has found what it would press there and read the form back. */
  readonly until?: number;
  readonly day: string;
  readonly hands: Hands;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly halted: () => 'touched' | 'paused' | 'stopped' | 'time' | undefined;
  readonly yours: (say: string, ready: () => Promise<boolean>) => Promise<boolean>;
  /** Each is one write to taught_runs. 'begin' comes before the act; when it can't be written, the act isn't done. */
  readonly note: (at: number, what: 'begin' | 'refused' | 'sent' | 'done', left: Left) => void;
}
```

A run begins with `front(app)` of its first move, unless that opens something: after a card was answered in a terminal,
the terminal is in front. Then for each move:

1. `halted()`: the owner touched the mouse or a key, ctrl+c, a pause of the assistant, the time is up.
2. **Look** every 300 ms for at most 12 s, until one scene has all of this together: the step's app and site; the target
   (6.3); and, for a step that sends, every field of its `form` still holding what quail wrote (`sameValue`), and its sign
   **not** there yet. What isn't right after 12 s is the reason it stops.
3. `note('begin')`, with `began` for a step that sends.
4. **Act on that same scene.** `NotActed`: `note('refused')` takes `began` back, and the run stops with "didn’t press it".
5. A field must hold what was written into it; `shows` keeps how the page wrote it.
6. **A step that sends**: look for its `proof` for 12 s. There: `note('sent')`, which clears `began` and adds one to
   `sent` in one `UPDATE`. Not there, or no proof: the run ends in doubt, with `began` set.
7. Any other step: look until its `after` holds.
8. `note('done')`.

Before every act that doesn't send, the fields that can be seen are checked too, so a page that empties one is noticed at
once. With `until`, step 2 is done for the move it stops before: a try shows whether “Submit” can be found and the form
read back. A `form` field nobody filled in in this run or the one before it stops it, so a run never sends a form it
doesn't know. An `optional` press that isn't there is left out and named in the receipt and on the next card.

A `hand` step in the middle says `Your turn: type your password for time.example.com yourself. Quail goes on by itself.`
and waits up to 3 minutes for its `after`; the guard rests meanwhile.

### 6.3 Which element: `find()` in `src/teach/match.ts`

A score between 0 and 1: the share of what is known about the target that an element agrees with. Weights: role 1, name
4, id 4, link path 2, what it is in 1.5, the texts beside it 1.5, its row 5, its place 0.5. It is **found** when all hold:

- the best score is at least 0.62 and leads the next by 0.1;
- the id or the whole name is the same, and something around it agrees too;
- it isn't one of several with the same words of which one has gone;
- the best one is allowed: for a field, any; for a press that is `none`, the same words, or words on the harmless list;
  for a step that sends, the same role and the same words;
- **a name given each time** (an input or a column): the same role as shown, the same words, the same kind of link, and
  `riskOfWords(value)` neither `pay` nor `delete`, nor `commit` unless the step already sends. There is no exception for
  equal words.

One that isn't allowed still counts as a rival. So when the button that was shown now says something else, quail doesn't
take the next best one.

### 6.4 The performer: `src/autonomy/perform/skill.ts`

- `stale(e)`: `Showing quail tasks is switched off.` · `“Send my timesheet” was changed since this was asked. Ask again.`
- `takes(e)`: `{ ms: 30 s + 15 s for each move, at most 15 minutes, screen: true }`.
- `act(e, { signal })`: `state` of the helper (locked: `NotDone('The Mac is locked, so quail didn’t start.')`);
  `takeScreen('using')`; the guard (`StartSense('demo', { mode: 'guard' })`), without which it doesn't start; the
  `taught_runs` row; a countdown of 3 s; `replay`; the row's end; lets go of everything.
- What comes of it, by code from `Left` alone (`words.ts`):

| Left | The effect | Text |
|---|---|---|
| `ok` | `done` | `receipt()` |
| stopped, `began` | an error, so core asks `look()`: `unknown` | `stopLine()` |
| stopped, `sent` > 0, not `began` | `done` | `“Submit” went through. You took over at step 8, so quail stopped.` |
| stopped, `sent` = 0, not `began` | `NotDone`: `failed` | `… Nothing was sent.` |

- `look(e)` reads the row, also when quail was killed: `lookAt()`: `began` is `'unsure'`; else `sent` > 0 is a receipt, `4
  of 12 rows were sent. Then quail was stopped at step 6, row 5.`; else `'no'`. **`Nothing was sent.` is written in one
  place, `sentLine()`, and only for `sent` 0 and `began` 0.**
- `settled(e, happened)` (13), when the owner has looked: `happened` adds one to `sent`, clears `began`, moves `at` on by
  one and gives a receipt. Not: clears `began`; with `sent` > 0 it still gives a receipt, so that a row of which four went
  out isn't recorded as nothing.

No text from the window is in a receipt, a stop or anything a model is told, but for the sign that is written in the
program and what a field says in place of the value quail wrote.

### 6.5 Two kinds, one tool

`KINDS` has both already (core 4.1):

| Kind | Scope | When |
|---|---|---|
| `skill.run` | `skill:<name>#<12 of the hash>` | `prepare`, or a program that sends nothing and has no `hand` step |
| `skill.finish` (`tier: 'ask'`) | the same | everything else |

```ts
// src/tools/assistant/run-skill.ts: effect = skillDraft, approval = the kind's `asks`, in no tool set
export const RunSkill = z.strictObject({
  skill: z.string(),
  version: z.number().int(),
  inputs: z.record(z.string(), z.string()),     // a table: CSV with its header line
  /** Only up to the first step that sends. */
  prepare: z.literal(true).optional(),
  /** Goes on from that run: the id of its effect. */
  of: z.number().int().optional(),
});
// src/teach/draft.ts
export function skillDraft(a: z.infer<typeof RunSkill>): EffectDraft | { problem: string };
```

`run_skill` is in no model's tools and only `effectTool` knows it, so the desk can read a saved row again. Each run is
made by code: `proposeCall({ origin: () => 'demonstration', cause: 'demonstration:<uuid>', … }, { tool: 'run_skill', args,
control: OWNER_SAID }, KINDS[kind].asks, signal)`. With a reason the row always waits (core 5.6). The tool's own
`approval` gives the same sentence, so core 7.2 step 2 finds the reason unchanged.

`skillDraft` works from the arguments and the tables alone:

- `shown.title` is the goal and the apps; `rows` the inputs (a date by `whenSaid`) and `Uses`; `body` the steps with the
  values filled in (`programLines`), a table's rows whole, `unread()`, and the notes below.
- **For a press that is named by an input or a column, a value that promises more than was shown is refused**, by the same
  `wrongName()` that `find()` uses: `“Delete all projects” is not something quail presses here.`
- With `of`, the card has what the form holds, from `taught_runs.form`: `Filled in now: client: Birch · hours: 32.00 ·
  week_ending: 01/01/2027`, and what was left out. A run with `of` needs that run's row, of the same version and inputs,
  stopped or ended less than 12 hours before it was asked (`until`), and not in doubt: `Look first whether “Submit”
  worked, then say.`
- A program whose form holds something a `read` step found is done in two parts: `prepare` first, then the card with what
  it read. That card's `content` is `OWNER_SAID` joined with `{ writers: ['app:<bundle id>' or 'site:<host>'], holds: {
  screenText: [] } }`.
- The last run with the same inputs that sent something: `You sent this with the same inputs on Friday 1 January, 16:12.`
- Problems, each a sentence: `hours is missing.` · `“forty” is not a number.` · `“next week” is not a date.` · `The table
  needs the columns item, hours.` · `More than 50 rows: do it in parts.` · `Say first whether step 6 sends something.`
  (an open question of 5.4 about sending)

A loop that sends is one card. Stopped at row 5, **go on** (8.3) starts at the move it stopped at, with the rows before it
done.

## 7. Keeping it

### 7.1 Tables: `TAUGHT_SCHEMA` in `src/store/teach.ts`

Run as written in `node:sqlite` (`store.test.mjs`). `initSchema` runs it after `ASSISTANT_SCHEMA`.

```sql
CREATE TABLE IF NOT EXISTS taught_demos (
  id TEXT PRIMARY KEY,                -- a uuid; its events are in <dataDir>/demos/<id>/events.jsonl
  goal TEXT NOT NULL,                 -- what the owner said it is for
  state TEXT NOT NULL DEFAULT 'recording' CHECK (state IN ('recording', 'read', 'failed')),
  problem TEXT,
  day TEXT NOT NULL,                  -- YYYY-MM-DD when it was shown
  steps INTEGER NOT NULL DEFAULT 0,   -- clicks, fields and keys so far
  started INTEGER NOT NULL, ended INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS taught_versions (
  skill TEXT NOT NULL, version INTEGER NOT NULL,
  hash TEXT NOT NULL,                 -- hashOf(program): sha256, without the examples
  program TEXT NOT NULL,              -- JSON Program
  about TEXT NOT NULL,                -- one line for the list; made from the goal
  asks TEXT NOT NULL DEFAULT '[]',    -- JSON Ask[]: what the owner has not answered yet
  notes TEXT NOT NULL DEFAULT '[]',   -- JSON: what was left out and why
  came TEXT NOT NULL DEFAULT '{}',    -- JSON Compiled.came: the texts a sign may be picked from
  demo TEXT,                          -- the recording it came from
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'tried', 'on', 'old')),
  made INTEGER NOT NULL, changed INTEGER NOT NULL,
  PRIMARY KEY (skill, version)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS taught_on ON taught_versions(skill) WHERE state = 'on';
CREATE UNIQUE INDEX IF NOT EXISTS taught_draft ON taught_versions(skill) WHERE state IN ('draft', 'tried');

CREATE TRIGGER IF NOT EXISTS taught_frozen BEFORE UPDATE OF hash, program ON taught_versions
WHEN old.state <> 'draft'
BEGIN SELECT RAISE(ABORT, 'a version that was tried is not changed'); END;

CREATE TABLE IF NOT EXISTS taught_runs (
  id TEXT PRIMARY KEY,                -- a uuid
  effect INTEGER NOT NULL UNIQUE,     -- its row in effects
  skill TEXT NOT NULL, version INTEGER NOT NULL,
  after INTEGER,                      -- the effect of the run it goes on from
  until INTEGER,                      -- the move it stops before; NULL: to the end
  state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'done', 'stopped')),
  at INTEGER NOT NULL,                -- the move it does next, counted with the loops written out
  began INTEGER NOT NULL DEFAULT 0,   -- 1 from just before a move that sends until it was seen to work
  sent INTEGER NOT NULL DEFAULT 0,    -- how many moves that send were seen to work in this run
  read TEXT NOT NULL DEFAULT '{}',    -- JSON: what `read` steps found; label screenText
  form TEXT NOT NULL DEFAULT '[]',    -- JSON Filled[]: what it filled in since the last send
  skipped TEXT NOT NULL DEFAULT '[]', -- JSON number[]: moves left out because their target was not there
  stop TEXT,                          -- JSON Stop, without the scene
  started INTEGER NOT NULL, ended INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS taught_runs_skill ON taught_runs(skill, started);
```

- `taught_frozen` is why a yes can trust a version: what was tried or is on can't be changed under its hash.
- **The first edit of a tried version**, in this order in one `BEGIN IMMEDIATE`, since the index allows one open version:
  `UPDATE taught_versions SET state = 'old' WHERE skill = ? AND state = 'tried'`, then the `INSERT` of the next version as
  `draft`, with the edit in it.
- **`note`** is one statement: `UPDATE taught_runs SET at = ?, began = ?, sent = ?, read = ?, form = ?, skipped = ? WHERE
  effect = ? AND state = 'running'`. No change is an error, so the act isn't done. `fullfsync` as for the claim (core 5.3)
  when `began` is set.
- `src/store/teach.ts` is the only module with these statements. What zod can't read counts as not there: `Quail can’t
  read this skill any more. Show it again.`

### 7.2 `src/teach/shelf.ts`

```ts
export interface Shelf {
  edit(skill: string, version: number, hash: string, edits: readonly Edit[]): Told;
  /** Turns a version on; the one before becomes 'old' and its standing yeses, if there ever are any, end. */
  keep(skill: string, version: number, hash: string, on: Surface): Told;
  /** Throws away the open draft, or a tried version that wasn't kept. The version that is on stays. */
  drop(skill: string, version: number): Told;
  off(skill: string): Told;
  forget(skill: string): Told;
}
export function createShelf(config: Config, desk: Pick<Desk, 'view' | 'end'>): Shelf;
```

- `keep` needs `mayGrant(on)`. It asks, in this order: the hash is the one that was drawn (`This changed since you opened
  it. Look again.`); no question about sending or a date with two readings is open; a run of this version is `done` (`Try
  it once first: quail hasn’t done it yet.`). Then in one transaction `on` becomes `old` and `tried` becomes `on`.
- A run turns a `draft` into `tried` just before it starts.
- `drop`: a draft is deleted; a tried one becomes `old`, since a run names it. `Thrown away. Version 1 goes on working.`
- `forget` asks first: `This deletes the skill, its versions and its recording. What it did stays under What quail did.`

A skill is only in the database: no folder, no `SKILL.md`. An ordinary skill's description stands in the prompt of every
chat; this one costs none, and nothing on disk can be changed behind a version's hash.

## 8. Using it

### 8.1 `/<skill>`: `src/interaction/slash/taught.ts`

`runCommand` (`src/interaction/slash/index.ts:113`) asks `taughtNamed(word)` after the built-in commands and before the
caller's custom commands and skills, when `assistant.demonstrations` is on. It answers only at the Mac itself, as
`/schedule` does: `This works only on the Mac it was shown on.`

1. The rest of the line. `client=Birch hours=38` is read by code. Anything else goes to `readInputs`:

   ```ts
   // src/teach/ask.ts: askJson (spec-missions 5.6), what 'read', no tools, the owner's words as its one piece
   export async function readInputs(config: Config, p: Program, words: string, day: string, signal: AbortSignal):
     Promise<{ inputs: { [name: string]: string }; missing: string[] } | { problem: string }>;
   ```

   The request has the owner's words, the day, and each input's name, label and kind. It has no recorded example. Code
   then checks: a `text` or `choice` that isn't in the owner's words is dropped, a number or a date has to be one.
2. What is missing takes its `usual`. Still missing: `Still needed: hours. Type /send-my-timesheet hours=38 client=Acme`,
   and nothing happens.
3. `proposeCall`, whole. The card is shown with `host.confirm`, as `/assistant yes 12` does, and answered through the
   desk. The row waits on the Assistant page as well.
4. When it ends, `host.notice` says the receipt or the stop. The chat's model is told nothing: it isn't part of the
   conversation, and nothing in the chat's prefix changes. A model that is asked for it says to type the name (core 16.6).

### 8.2 From the shell

```
quail assistant teach "Send my timesheet" [--name timesheet]
quail assistant taught                              what you showed quail
quail assistant taught send-my-timesheet            its steps, inputs, versions, last runs
quail assistant taught send-my-timesheet try | run client=Birch hours=32 [rows=@hours.csv]
quail assistant taught send-my-timesheet edit       the questions again, then each step in turn
quail assistant taught send-my-timesheet keep | drop | off | go-on | why | forget
quail assistant taught stop                         stops a run or a recording
```

`why` prints the scores of the last run that stopped. `/assistant taught` in a chat prints the list and which command to
type.

### 8.3 Going on

After a stop that isn't in doubt: `Go on from step 4? [y/N]`, or later `… go-on`. That is a new card with `of`. It starts
at `at`, with `read` and `form`, and every field of the form is checked before anything is pressed. A run in doubt first
asks `Did “Submit” go through? Look in Safari. [yes/no]`, which is the desk's `settle`; then the same.

## 9. When something goes wrong

The sentences are `stopLine()` in `watch-2/words.ts`. Each ends with what was sent, from `sentLine()`.

| What | The owner reads |
|---|---|
| They touched the mouse or a key | `You took over at step 4, so quail stopped. Nothing was sent.` |
| ctrl+c, `stop`, a pause | `Stopped at step 4. Nothing was sent.` |
| The element is gone | `Quail can’t find “New entry” any more, so it stopped at step 2. Nothing was sent.` |
| Two look alike | `Quail sees more than one thing that could be “New entry”, so it stopped at step 2. Nothing was sent.` |
| Another app, site or a sign-in page | `Quail expected time.example.com and got login.example.com, so it stopped at step 2. If it is a sign-in page, sign in yourself, then go on. Nothing was sent.` |
| A field says something else | `“Hours” says “36” and not what quail filled in, so it stopped at step 6. Nothing was sent.` |
| A field of the form isn't there | `Quail can’t see what it filled in for “Hours” any more, so it stopped at step 6. Nothing was sent.` |
| The button changed at the last moment, or another app came to the front | `“Submit” changed at the last moment, or another app came to the front, so quail didn’t press it. It stopped at step 6. Nothing was sent.` |
| The sign was there before the press | `What shows that “Submit” worked was there before quail pressed it, so it stopped at step 6. Nothing was sent.` |
| The check after a step failed | `Quail pressed “New entry” and what came after it wasn’t what you showed, so it stopped at step 2. Nothing was sent.` |
| No sign after a step that sends | `Quail pressed “Submit” and then couldn’t see “Timesheet sent”. Look yourself, then say.` Never pressed again by itself |
| A step that sends has no sign | `Quail pressed “Submit”. Nothing tells it whether that worked. Look yourself, then say.` |
| It stopped after a send | `“Submit” went through.` or `4 of 12 rows were sent.` in place of `Nothing was sent.` |
| Quail or the Mac went down in the middle | from the row: in doubt, or `4 of 12 rows were sent. Then quail was stopped at step 6, row 5.`, or `Nothing was sent.` |
| The window has over 1,500 elements | `This window is too big for quail to read whole, so it stopped at step 3.` |
| The guard didn't start | `Quail didn’t start: it couldn’t watch for your hand on the mouse.` |
| The recording had nothing in it | `Quail saw no clicks. Is Quail Sense allowed under Input Monitoring?` The folder is deleted |
| A gap in the recording | on the review: `Quail missed about 5 seconds after step 3. Check it there.` |
| A step's element has no name and no lasting id | on the review: `Quail sees no name for the button in step 3, so it may not find it again.` |

## 10. Surfaces, settings, what leaves the Mac

- The core's Assistant page and `quail assistant` show a skill's cards, receipts and rows in doubt with no code of this
  spec, since they are effects. `AssistantView.recording` has `demonstration` while it watches.
- One setting: `assistant.demonstrations`, `false`, in the template as `learns by watching you once`.
- **Nothing of a recording leaves the Mac**, and no model on the Mac sees it either. The one request (8.1) has what the
  owner typed in the chat and the names of the inputs.

## 11. Tests

The prototype's tests become `test/teach-*.test.ts`, with its made-up Mac as `test/fakes/screen-world.ts`. **It has the
helper's own rules**: `press` and `set` throw `NotActed` for any scene but the last one looked at, `key` and `menu` for an
app that isn't in front.

| Test | Shows |
|---|---|
| `teach-compile` | the examples of 5.1; the same recording gives the same bytes; no recorded value in a step; a week of equal hours is five inputs; a corrected field is one; Preview then Submit isn't folded |
| `teach-risk` | `Save`, `Log hours`, `Add`, `Create`, `Done`, `OK`, `Update`, `Request time off`, `Genehmigen`, `Absenden`, `Enviar`, `Next` after a form, on a site whose path stays the same: a try sends none of them. A link, a button without a name, Mail's cmd+shift+D, Space on a button, a menu item |
| `teach-sign` | a site that takes the form without changing its path; one that refuses it; `Sending` that stays; a sign left over from the row before |
| `teach-match` | a rival whose words changed; a name given each time against every word for paying, deleting and sending: nothing is pressed; 1,000 windows of `sim.mjs` with a fixed seed and the wrong presses under 2.5%; 1,500 elements under 100 ms |
| `teach-replay` | every row of 9 that has to do with the screen; every condition of `mutants.mjs` |
| `teach-finish` | the scene the form was read in is the one that is pressed; a helper that refuses leaves `began` 0; a form changed, emptied, short of a field, on another page, or behind a dialog that hid it; `32` shown as `32.00`; a stopped run gives its `form`, and one without can't go on; `optional` on a field or on a step that sends doesn't parse |
| `teach-crash` | a child process killed with SIGKILL. A single send: before the note `no`, after it `unsure`, after the press `unsure`, after the sign a receipt. Row 5 of 12: before the note `4 of 12 rows were sent`, after it and after the press `unsure`, after the sign `5 of 12` |
| `teach-draft` | the same arguments, the same digest, in another `LANG` and time zone; another version, another scope; each problem of 6.5; a value that names something risky |
| `teach-kernel` | the two kinds through the desk and `runEffect`: always a card; a version that changed asks again; `settle` with 4 rows sent is a receipt both ways |
| `teach-shelf` | an edit of a tried version, then a try, then keep; drop of each state; an open question keeps it from being kept |
| `teach-record` | the order of 4.1; nothing written before `configure`; what `NEVER` holds is in no file; a killed recorder leaves a draft; a sign that comes 5 s after the last press; files gone after 7 days |
| `teach-slash` | words to inputs with `fake-openai`; a value the owner didn't say is dropped; no example in the request; not on another machine |
| `screen` (more) | the joined Swift file compiles (Mac only); each new command's arguments; which error codes are `NotActed` |
| `sense-build` (core's, one file for all) | the rules of 13 |

## 12. What only the owner can try

| # | Try | Pass | If it fails |
|---|---|---|---|
| 1 | The throwaway recorder with Accessibility and Input Monitoring of its own: do clicks arrive, does it read Safari's page? | both | stop: Quail.app itself would have to record, against I14 |
| 2 | Time and names of `readScene` on the two sites, in Safari and in the browser they really use | under 1 s; 9 of 10 things pressed have a name or a lasting id | those sites can't be done; say so and stop |
| 3 | `AXManualAccessibility` on Chrome and one Electron app: does the tree come, is the app slower? | | Safari only |
| 4 | Is what was clicked found when it was in a menu, a pop-up or a sheet that is gone 100 ms later? | 9 of 10 | look on hover only, or `hand` steps |
| 5 | with item 2: `set` in the two sites' own forms: does the page notice? A date picker? | | typing in place of `AXValue` for that field |
| 6 | with item 5: a page with nothing at stake, ten times on different days: how often does it stop, does it ever press the wrong thing? | never the wrong thing | new weights, from the kept windows |
| 7 | with item 4: does the guard see the owner's hand and never quail's own events? | | the mark goes by event source |

## 13. Changes to the core contract

| # | Core | Change | Why |
|---|---|---|---|
| X1 | 7.1, 7.2 step 6 | For a row whose `takes()` has `screen`, `answer` returns after the claim: `Quail starts in 3 seconds. Touch the mouse or a key to stop it.` The end comes with the row, as every change does; a caller that wants to wait passes `wait: true` (the terminal) | A request from the page can't stay open for 15 minutes |
| X2 | 5.3, 12.3 step 4 | The keeper never performs a row whose `takes()` has `screen` in this version. One it finds due after a crash goes to `waiting`: `Quail stopped just after you said yes. Say it again if you still want it.` | The pass waits for `runEffect`, so a run of 12 minutes would hold up mail. And the mouse shouldn't move minutes after a yes |
| X3 | 5.1, 7.1 | `Performer.settled?(e: EffectRow, happened: boolean): Receipt \| undefined`, called by `settle` in its transaction. A receipt makes the row `done`, also for `happened: false` | Four of twelve rows went out and the fifth didn't: that is not "nothing happened" |
| X4 | 1 (I14), 15.1, 15.4 | One `test/sense-build.test.ts` for core, recall and this spec. In every source of `quail-sense`: no `AXUIElementPerformAction`, `CGEventPost`, `.post(tap:`, `postToPid`, `NSWorkspace.shared.open`, `openApplication`, `NSAppleScript`, EventKit `save` or `remove`, `AVAudioFile`, `ExtAudioFile`, `AVAssetWriter`. `AXUIElementSetAttributeValue` once, in recall's `Reader.swift`, for `AXManualAccessibility`. `CGEvent.tapCreate` once, in `Demo.swift`, with `.listenOnly`. The list of sources comes from `sense-build.mjs`, so a new file is covered | As it stood, compiling `elements.swift` into `quail-sense` broke both this and recall's R9 |
| X5 | 12.3 step 10 | The daily work calls `trimDemos(now)` | 4.1 |
| X6 | 18 | `assistant.demoDays` and `assistant.demoSkip` go | nothing to set |
| X7 | 15.1 | `demo` doesn't use the microphone and needs no Screen Recording | no listening, no pictures |
| X8 | 16.6 | `status` also gives the names of the kept skills, one line each | so the model can say `Type /send-my-timesheet` |
| X9 | 16.1, 16.2 | `taught`, `screen` and the thirteen methods wait for item 6 | nothing uses them yet |

**Not asked any more**: the action `skill` on the chat tool (core 24.6, W8). It stays `status | mail | message | stop`.

Taken by the core and left unused until item 9: `wait`, the runner `taught`, `run_skill` in the purpose `mission`, the
starter `skill`, `held` with `screen`.

## 14. BUILD NOW

Each lands green with `assistant.demonstrations` off. Lines are without tests. "Exists" means in the prototype.

| # | Item | Files | Lines | Needs |
|---|---|---|---|---|
| 0 | **The throwaway recorder**, never merged. A small app `Quail Try.app`, signed with `Quail Local Signing`, from `watch-2/swift/{elements,demo}.swift`: writes `events.jsonl` in a folder the owner names; the prototype's `compile` and `programLines` print what it made of it. Tries 1 to 4, on two sites the owner really uses. The owner starts it, gives it the permissions, and takes them away afterwards. **The lead writes the answers down before anything else is started** | outside the repo | 250 | the owner, half an hour |
| 1a | The program, and finding an element again | `src/teach/{scene,values,program,risk,match}.ts` | 620, exists | 0 |
| 1b | The compiler and edits | `src/teach/{compile,edit}.ts` | 620, exists | 1a |
| 2 | Hands | `src/screen/{elements,hands,state,helper}.swift`, `src/screen/index.ts`, `scripts/{build,desktop-package,sense-build}.mjs`, `test/sense-build.test.ts` | 450 | core 12 for the sense part; try 5 |
| 3a | Doing it again, and the words | `src/teach/{replay,words}.ts` | 510, exists | 1a |
| 3b | Tables, the draft, the performer | `src/store/{teach,db}.ts`, `src/teach/{draft,screenuse,mac}.ts`, `src/tools/assistant/{run-skill,effecttools}.ts`, `src/autonomy/perform/{skill,index}.ts`; X1 to X3 in `src/autonomy/{desk,run,effect}.ts` and `src/keeper/keeper.ts` | 650 | 1b, 2, 3a, core 9 |
| 4 | The recorder | `src/sense/{demo.ts,swift/Demo.swift}`, `src/teach/record.ts`, `src/tools/screen.ts` (exports `COMMAND_APPS`), `src/{paths,privatepaths}.ts`, `src/keeper/keeper.ts` (X5) | 600 | 1b, 3b, core 12 |
| 5 | Keeping it, the shell, `/<skill>` | `src/teach/{shelf,ask}.ts`, `src/cli/{teach,commands}.ts`, `src/interaction/slash/{taught,index,assistant}.ts`, the setting in `src/config/*`, README, CHANGELOG | 650 | 3b, 4, `askJson` |

About 4,100 lines, of which 1,750 exist; the version before was about 7,000. 1a, 1b and 3a are pure files and touch no
file of the core. Item 3b changes the core's `run.ts` and `keeper.ts`: one reviewer looks only at whether anything can now
run that could not before. Without the guard of item 4 the performer refuses to start, so nothing can move the mouse
until then.

**After 5, stop.** Use it. What comes next is decided by `SELECT skill, count(*) FROM taught_runs WHERE state = 'done'
GROUP BY skill`: nothing of 15 before one skill has ten.

## 15. LATER

Kept short. What is written here are the rules a later design has to keep, each found by a review of the first version.

| # | What | Rules |
|---|---|---|
| 6 | Methods and the panel (`src/engine/teach.ts`, `electron/hud.ts`) | The recording and its scenes go to no browser elsewhere. The panel holds no word from a window but the step's own line |
| 7 | The page (`web/src/views/{Taught,TaughtReview}.tsx`) | Every change is an `Edit` through `Shelf`. **Throw away my changes** is `drop` |
| 8 | Repair: the nearest elements after a stop, the owner picks one; "show quail from here" | Never for a step that sends. The pick makes the next version through `edit`, with its risk worked out from the new words; it goes into an open draft too, so a draft never blocks a repair. The version that comes of it is tried like any other |
| 9 | Set times, missions, standing yeses for `skill.run`, quail's own tools after the last step | **The keeper starts a screen run beside the pass**: one at a time, a row in `sending` is passed over, `stop()` aborts it and waits at most 3 s; the test has a mail that comes in during a run of 12 minutes. **A failure is told**: `taught` wakes for `effect.failed` and `effect.unknown` as well as `effect.done`, and for a set time that was skipped, with the notice `{ what: 'stopped'; effect: number; title?: string }`: `Quail couldn’t do something you planned` / `Open the Assistant page to see where it stopped.`; the test has a set time whose button is gone. **What was read keeps its label**: an action whose text has a `read` part has `control` and `content` `OWNER_SAID` joined with `{ writers: ['app:<bundle id>' or 'site:<host>'], holds: { screenText: [] } }` for each; a `read` part in `to` is refused; it goes through `proposeCall`, and its arguments are never printed to a model; the test has a standing yes that would cover it, and it asks. A standing yes covers one version and never `skill.finish` |
| 10 | The model's pass over a draft, listening, pictures | **It suggests; the owner takes each suggestion or leaves it**: `label`, `hint`, `optional`, what shows that it worked. None is applied by itself, and the review says `Quail suggests 3 changes`, each with what it was and what it would be. The one-line description is made by code from the goal, never by a model. A label or description with a web address or over 100 characters is refused. A model never unmarks, joins or adds. Sound needs X4 changed on purpose: today `quail-sense` can't write a sound file |

Also left out, and why: loops over every row the window shows (one demonstration can't prove them, and nobody has seen the
list); keeping a task as written instructions; dragging and right-clicking (try 4 first); Chrome through its debugging
port; finding things by picture; loops in loops; skills on quail on the web.

## 16. For the owner to decide

| Question | Built on |
|---|---|
| Which two sites or apps would you show quail first? | none: item 0 can't start without the answer |
| May a skill ever press a button that sends without asking? | No. It asks every time |
| May quail repair a skill, start one by itself, or listen while you show it? | Not until you ask for it by name |

## 17. Changed since the version before

| Was | Is | Where |
|---|---|---|
| Located in one look, read back in a second, pressed from the first; the terminal stayed in front | One scene for the button, the form and the press; `front()` first; `NotActed` takes `began` back | 6.1, 6.2 |
| A press was harmless unless something said otherwise | `unclear` unless something says it is harmless; the owner answers | 5.2 |
| Risk came from the demonstration's words alone | also from each value that names what is pressed; different buttons are never folded | 5.1, 6.3, 6.5 |
| A crash after a send said "Nothing was sent" | `taught_runs.sent`; `lookAt()`; `settled()` | 6.4, 7.1 |
| The site being the same could count as sent; one check for the whole program | each step that sends has its own proof | 5.3 |
| Fields were forgotten when they went out of sight | the form is fixed by the demonstration | 5.3, 6.2 |
| `32.00` was not `32`; a corrected field was two steps | `sameValue`; one step for each field | 3, 5.1 |
| Equal values were one input | one input for each field, and a question | 5.1 |
| An edit of a tried version broke the index; a draft couldn't be dropped | one transaction; `drop` | 7.1, 7.2 |
| `parts`, `Done[]`, `skipRows`, `fresh` | one list of moves and the index of the next | 6.2 |
| `elements.swift` could act | `hands.swift`, in the screen helper only | 6.1, 13 |
| A look at a big page took 5 s for each element looked for | 10 ms | 0.1 |
| Items 1 to 10 | 0 to 5; the rest waits | 14, 15 |
