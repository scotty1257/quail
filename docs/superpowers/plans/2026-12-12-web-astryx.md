# quail web on Astryx: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild every page of the browser client (`web/`) from Astryx components on the neutral theme, with the
pixel bird and a purple accent, aligned at every window width.

**Architecture:** Astryx's prebuilt CSS and components replace `web/src/app.css` and quail's hand-built markup.
`<Theme>` wraps the app with the neutral theme; one CSS block re-points the accent tokens to quail's purple. Pure
logic (routing, composer keys, tool-row rules, markdown safety) stays where it is; only the views change.

**Tech Stack:** React 19, `@astryxdesign/core@0.7.23`, `@astryxdesign/theme-neutral@0.7.23`,
`@stylexjs/stylex@^0.19.0` (runtime only), esbuild, vitest with `renderToStaticMarkup`.

**Spec:** `docs/superpowers/specs/2026-12-12-web-astryx-design.md`

## Global Constraints

- Astryx packages pinned exactly at `0.7.23`; all three in `devDependencies`.
- Never run `astryx init` (it writes CLAUDE.md). Read component docs with
  `npx -y @astryxdesign/cli@0.7.23 component <Name>` (add `--detail full` for anatomy and theming).
- Purple only in six places: primary buttons, selected SideNav item, focus ring, links, the owner's message bubble,
  the mode badge. Everything else neutral.
- Accent values: light `#7c3aed`, dark `#b794f6` (from `LIGHT_PALETTE.accent` / `DARK_PALETTE.accent` in
  `src/art/palette.ts`); on-accent `#ffffff` / `#1a1625`; text-accent `#6d28d9` / `#c9aefa`; accent-muted
  `#7c3aed24` / `#b794f633`.
- Dark stays the default theme; the stored choice in `web/src/theme.ts` drives `<Theme mode>`.
- Behaviour is unchanged: every label, role, key, route and request the current tests check stays, except class
  names and markup that belonged to the old look.
- No raw colours, sizes or durations in quail's own CSS rules outside the accent block: use Astryx tokens
  (`var(--spacing-4)`, `var(--color-text-secondary)`, `var(--radius-container)` …).
- User-facing text: plain English, sentence case (CLAUDE.md).
- Work lands on the branch `web-astryx`; `main` is fast-forwarded to it once Task 9 is green.

## Review Focus

1. **A phone (390×844):** the sidebar becomes AppShell's drawer, the open conversation's title shows in the top bar,
   and the composer stays above the on-screen keyboard. Owned by Task 2 and Task 8; checked by screenshot in Task 9.
2. **Very long text:** a 200-character conversation title, a long folder path, a long unbroken model name and a long
   tool label must truncate or wrap inside their column, never widen the page. Tests in Task 2 (title) and Task 7
   (tool label); screenshot in Task 9.
3. **Light theme:** every page is legible with `data-theme="light"`, and the bird's feathers switch. Test in Task 1
   (contrast in both modes); screenshot in Task 9.
4. **Keyboard only:** Tab reaches the nav, the composer, approval buttons and row actions with a visible purple focus
   ring; approval keys (y, a, p, n) and composer keys still work. Tests in Task 7 and Task 8 keep the existing key
   tests; Task 9 checks the ring by screenshot.
5. **Unsafe model output:** a reply with `[x](javascript:alert(1))`, raw `<img onerror>` and an image link renders
   as text, as today. Task 7 keeps `test/web-markdown.test.ts` passing unchanged.

---

### How each task runs

Each task is one implementer in its own worktree (`.claude/worktrees/…`), then a reviewer, then the lead
cherry-picks onto `web-astryx` and runs `npm run check` there. The implementer first runs
`git merge --ff-only web-astryx` and `ln -s /Users/scotty/source/quail/node_modules node_modules`. The lead has
already installed the three packages into that `node_modules` (`npm install --no-save`), so no task installs
anything. Implementers leave CHANGELOG.md, README.md and PLAN.md alone and report a proposed CHANGELOG line.

`web/src/app.css` is shared. Task 1 leaves one marked section per area (`/* == Frame == */`, `/* == Pages == */`,
`/* == Conversation == */`, `/* == Composer == */`, `/* == Sign in == */`); a task adds rules only inside its own
section, so parallel tasks merge cleanly.

---

### Task 1: Foundation: packages, build, theme and stylesheet

**Files:**
- Modify: `package.json`, `package-lock.json` (`npm install --package-lock-only -D -E @astryxdesign/core@0.7.23 @astryxdesign/theme-neutral@0.7.23` and `npm install --package-lock-only -D @stylexjs/stylex@^0.19.0`)
- Modify: `scripts/web-build.mjs`, `web/src/main.tsx`, `web/src/theme.ts`, `web/index.html` (theme-color)
- Create: `web/src/astryx.css` (Astryx imports + accent block), `web/src/views/Root.tsx`
- Rewrite: `web/src/app.css`
- Test: `test/web-style.test.ts` (rewrite), `test/web-build.test.ts`, `test/web-theme.test.ts`

**Interfaces:**
- Produces: `Root({ children }: { children: ReactNode }): ReactNode` in `web/src/views/Root.tsx`: renders
  `<Theme theme={neutralTheme} mode={useTheme()}>` (built theme from `@astryxdesign/theme-neutral/built`).
  `main.tsx` wraps everything it renders (App, SignIn, Enroll) in `<Root>`.
- Produces: `THEME_COLOR: Record<Theme, string>` = `{ dark: '#1b1b1b', light: '#f1f1f1' }` (neutral body colours).
- Produces: the section markers in `app.css` listed above.

- [ ] **Step 1: Write the failing tests**

`test/web-style.test.ts`, rewritten. Read `web/src/astryx.css` and `web/src/app.css` (comments stripped):

```ts
it('loads Astryx fonts, reset, components and the neutral theme, in that order, before quail's rules', …)
  // astryx.css @imports exactly: '@astryxdesign/theme-neutral/fonts.css', '@astryxdesign/core/reset.css',
  // '@astryxdesign/core/astryx.css', '@astryxdesign/theme-neutral/theme.css'; main.tsx imports './astryx.css'
  // before './app.css'.
it('re-points the accent to the palette's purple in both modes', …)
  // the [data-astryx-theme] block sets --color-accent: light-dark(LIGHT_PALETTE.accent, DARK_PALETTE.accent)
  // and --color-icon-accent the same; --color-on-accent light-dark(#ffffff, #1a1625);
  // --color-text-accent light-dark(#6d28d9, #c9aefa); --color-accent-muted light-dark(#7c3aed24, #b794f633).
it.each(['light', 'dark'])('reads accent text at 4.5:1 in the %s theme', …)
  // body/surface from neutralTheme.tokens ('--color-background-body', '--color-background-surface',
  // parsed from 'light-dark(a, b)'): on-accent on accent ≥ 4.5; text-accent on body and on surface ≥ 4.5;
  // text-accent and text-primary on accent-muted composited over body ≥ 4.5; accent on body ≥ 3 (focus ring).
it('uses only tokens in quail's own rules', …)
  // app.css has no #hex, rgb(, hsl(, px/rem/ms literals except 0, 1px and percentages; only var(--…).
it('keeps the theme-color meta on the neutral body colour', …)
  // THEME_COLOR equals the two body colours above; index.html's meta content equals THEME_COLOR.dark.
```

Keep the contrast and composite helpers from the current file. `test/web-build.test.ts`: `PACKAGES` also accepts any
specifier starting `@astryxdesign/core/` or equal to `@astryxdesign/theme-neutral/built`. `test/web-theme.test.ts`:
`THEME_COLOR` expectations change to the values above; its Settings `<select>` assertions stay for now (Task 6
changes them).

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/web-style.test.ts test/web-build.test.ts test/web-theme.test.ts`
Expected: FAIL (astryx.css missing, THEME_COLOR old values).

- [ ] **Step 3: Implement**

- `scripts/web-build.mjs`: `target: ['es2022', 'safari17']`; `loader: { '.css': 'css', '.woff2': 'file' }`. Update the
  doc comment (the client also bundles Astryx).
- `web/src/astryx.css`: the four `@import`s, then the accent block on `[data-astryx-theme]`, then
  `.astryx-side-nav-item[data-selected] { background-color: var(--color-accent-muted); color: var(--color-text-accent); }`.
- `web/src/app.css`: delete every old rule and token. Keep only: a header comment (what quail adds on top of
  Astryx), `.sr-only`, `.pixel-sprite { image-rendering: pixelated; }` with its size from `--spacing-*` tokens, and
  the five empty section markers. The old views lose their styling; later tasks rebuild them.
- `web/src/theme.ts`: new `THEME_COLOR`; `applyTheme` unchanged (Astryx's theme CSS also keys on `html[data-theme]`).
- `Root.tsx` as in Interfaces; `main.tsx` uses it.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npx vitest run test/web-style.test.ts test/web-build.test.ts test/web-theme.test.ts`
Expected: PASS.

- [ ] **Step 5: Whole check**

Run: `npm run check`
Expected: green. Tests that asserted old CSS-only behaviour and now fail (none expected outside web-style) are
reported, not deleted.

- [ ] **Step 6: Commit**

`feat(web): load Astryx with quail's purple accent` with a body naming the three new devDependencies and why.

---

### Task 2: The frame: sidebar, banners, page frame, bird

**Files:**
- Modify: `web/src/views/Shell.tsx`, `web/src/views/page.tsx`, `web/src/main.tsx` (notFound page only)
- Create: `web/src/views/Bird.tsx`
- Modify: `web/src/app.css` (Frame section only)
- Test: `test/web-shell.test.ts`, `test/web-pages.test.ts` (only the `LoadError`, `Loading` and notFound cases)

**Interfaces:**
- Consumes: `Root` (Task 1).
- Produces: `Bird({ size }: { size?: 'sm' | 'md' | 'lg' }): ReactNode`: the `Sprite` at 2×, 3× or 4× its 20×16 grid
  (`sm` 40×32 px, `md` 60×48, `lg` 80×64), `aria-hidden`.
- Produces: `Shell` with its current props unchanged (`current`, `notice`, `error`, `recent`, `currentId`, `title`,
  `children`), rendered as `AppShell` (`height="fill"`) with `sideNav` = `SideNav` whose header is
  `SideNavHeading heading="quail" headingHref="/" icon={<Bird size="sm" />}`; a section with `isHeaderHidden`
  holding the six pages as `SideNavItem` (`href={routePath({ page })}`, `isSelected={current === page}`); a section
  titled "Recent" with the recent items (`isSelected` for `currentId`), present only when `recent` is non-empty.
  `notice` renders as `Banner status="info"`, `error` as `Banner status="error"`, both in the `banner` slot,
  `collapsible={false}`. On a phone the top bar shows `title` (truncated with an ellipsis) when it is set.
- Produces: `Page({ title, actions, children })` unchanged in signature: an Astryx `Heading` (level 1) and the
  actions in one row, then `children`; the whole frame is a column with `max-width` from a `width` prop
  `'form' | 'wide'` (default `'form'`: about 48rem; `'wide'`: about 72rem), left-aligned in the main area with the
  shell's content padding. `LoadError`, `ErrorLine` use `Banner status="error"` with the Retry / Dismiss as a ghost
  `Button`; `Loading` uses `Spinner` with its text as the label. Their props are unchanged.

- [ ] **Step 1: Write the failing tests** (`test/web-shell.test.ts`, rewritten around behaviour)

```ts
it('lists the six pages as links, the current one selected')          // hrefs '/', '/sessions', '/projects', '/memory', '/settings', '/health'; exactly one aria-current="page" among them
it('puts the bird and the name quail in the sidebar heading, linking home') // one class="pixel-sprite", text quail, href="/"
it('shows the connection notice and an error as banners')              // texts present; no banner when neither is set
it('lists recent conversations under Recent, the open one selected')   // keep the current cases' data
it('leaves Recent out when there are none')
it('shows the open conversation's title for the phone bar, and nothing on other pages')
it('keeps a 200-character title to one line')                          // the title element carries the truncating class
```

Plus in `test/web-pages.test.ts`: `LoadError` still says "Couldn't load conversations: …" with a Retry button;
`Loading` still names what it waits for (role status or the text); the notFound page still says
"There is no page here."

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/web-shell.test.ts test/web-pages.test.ts`
Expected: the new shell cases FAIL.

- [ ] **Step 3: Implement** `Bird`, `Shell`, `Page`, `LoadError`, `ErrorLine`, `Loading`, the notFound page as
  `Page` with an `EmptyState`. Delete quail's drawer state and Escape handler (AppShell's drawer handles both). Use
  `npx -y @astryxdesign/cli@0.7.23 component AppShell SideNav MobileNav Banner Heading` for the APIs.

- [ ] **Step 4: Run the tests and see them pass**, then `npm run check` green.

- [ ] **Step 5: Commit** `feat(web): Astryx sidebar and page frame, with the bird in the heading`.

---

### Task 3: New, Conversations and Projects pages

**Files:**
- Modify: `web/src/views/Home.tsx`, `web/src/views/Sessions.tsx`, `web/src/views/Projects.tsx`
- Modify: `web/src/app.css` (Pages section only)
- Test: `test/web-pages.test.ts` (Home, Sessions, Projects cases only)

**Interfaces:**
- Consumes: `Page` with `width` (Task 2); `Suggestions({ onPick, disabled })` from `Brand.tsx` with its current
  props (Task 8 restyles it; do not edit `Brand.tsx` here).
- Produces: nothing new; page props unchanged.

- [ ] **Step 1: Update the tests first.** Keep every behavioural assertion for these three pages (labels, buttons,
  empty and loading text, search, the clone form, delete confirm). Replace `<span class="field-label">Mode</span>`
  style checks with the Astryx label text (e.g. `>Mode</label>`). New: on Home the suggested prompts render after
  the start form inside the page frame (one `Page`, the list inside it).
- [ ] **Step 2: Run** `npx vitest run test/web-pages.test.ts` and see the new Home case fail.
- [ ] **Step 3: Implement.** Home: `Page title="New conversation"`; Mode and Project as `Selector`; Start a
  conversation (`variant="primary"`), Today's briefing (`variant="secondary"`) in one row; `Suggestions` below.
  Conversations and Projects: `Page width="wide"`, search as `TextInput type="search"`, rows as `List`/`ListItem`
  with the title as a link and the actions as ghost `Button`s (delete `variant="destructive"`), the existing
  confirm step kept; the clone form as `TextInput` + primary `Button`.
- [ ] **Step 4: Run the tests and see them pass**, then `npm run check`.
- [ ] **Step 5: Commit** `feat(web): New, Conversations and Projects on Astryx`.

---

### Task 4: Memory page

**Files:** Modify `web/src/views/Memory.tsx`; `web/src/app.css` (Pages section); Test `test/web-pages.test.ts`
(Memory cases only).

**Interfaces:** Consumes `Page` (Task 2). Produces nothing new.

- [ ] **Step 1: Update the tests.** Keep every Memory assertion on behaviour (add, search, kinds, sensitive marker,
  edit, delete, undo, rebuild profile, export, history). Replace `class="badge sensitive"` with a check that the
  sensitive fact shows a `Badge` reading "Sensitive".
- [ ] **Step 2: Run** `npx vitest run test/web-pages.test.ts` and see the changed case fail.
- [ ] **Step 3: Implement.** `Page width="wide"` with Undo last change, Rebuild profile (secondary) and Export (ghost)
  as actions; add-a-fact `TextInput` + primary Add; search `TextInput type="search"`; facts as `List` rows with the
  kind as `Badge`, edit as `TextArea`; profile and history in `Section`s.
- [ ] **Step 4: Run the tests and see them pass**, then `npm run check`.
- [ ] **Step 5: Commit** `feat(web): Memory on Astryx`.

---

### Task 5: Sign in, Enroll and Approve

**Files:** Modify `web/src/views/SignIn.tsx`, `web/src/views/Approve.tsx`; `web/src/app.css` (Sign in section);
Test `test/web-pages.test.ts` (SignIn, Enroll, Approve cases only).

**Interfaces:** Consumes `Bird` (Task 2). Does not use `BrandMark` any more (Task 8 deletes it).

- [ ] **Step 1: Update the tests.** Keep the flows and texts. Replace the pixel-sprite/pixel-egg counts with: one
  `class="pixel-sprite"`, no `pixel-egg`, the heading "quail".
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement** each as a `Card` centred in the window (both axes, scrolls when the window is short):
  `Bird size="lg"`, `Heading` "quail", the field (`TextInput`) and the primary `Button`.
- [ ] **Step 4: Run the tests and see them pass**, then `npm run check`.
- [ ] **Step 5: Commit** `feat(web): sign-in pages on Astryx`.

---

### Task 6: Settings and Health

**Files:** Modify `web/src/views/Settings.tsx`, `web/src/views/Health.tsx`; `web/src/app.css` (Pages section);
Test `test/web-pages.test.ts` (Settings, Health cases), `test/web-theme.test.ts` (the Settings theme field).

**Interfaces:** Consumes `Page` (Task 2), `setTheme`/`useTheme` (`web/src/theme.ts`, unchanged).

- [ ] **Step 1: Update the tests.** Theme is now a `Selector` labelled "Theme" with options Dark and Light, its value
  the current theme; choosing Light calls `setTheme('light')` (test the handler through the view's props or by
  exporting the options builder). Keep every other Settings assertion (fields, help text, "Set in config.toml on the
  machine", save results, signed-in devices). Health: keep the checks and stats texts.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement.** Settings: `Page` (form width); one `Section` per group; text fields `TextInput` with
  their help as `description`; booleans `Switch`; machine-only fields read-only with a `Badge`. Health:
  `Page width="wide"`; stats as `MetadataList`, checks as `Table`.
- [ ] **Step 4: Run the tests and see them pass**, then `npm run check`.
- [ ] **Step 5: Commit** `feat(web): Settings and Health on Astryx`.

---

### Task 7: Transcript rows, approvals, code and the busy line

**Files:**
- Modify: `web/src/views/Transcript.tsx`, `web/src/views/ApprovalCard.tsx`, `web/src/views/CodeBlock.tsx`,
  `web/src/views/BusyLine.tsx`, `web/src/markdown.tsx` (class names only, no logic)
- Modify: `web/src/app.css` (Conversation section)
- Test: `test/web-transcript.test.ts`, `test/web-approval.test.ts`, `test/web-busy.test.ts`,
  `test/web-markdown.test.ts` (must pass unchanged)

**Interfaces:**
- Produces: `Transcript({ blocks, onAnswer, lastOutput })`, `groupBlocks`, `toolHasMore`, `LABEL_FITS`,
  `DETAIL_FITS` unchanged. `BusyLine({ turn })` keeps a root element with `className="busy-line"` and
  `role="status"` (Task 8's tests look for it).
- Produces: user rows as `ChatMessage sender="user"` + `ChatMessageBubble` with class `user-bubble` (purple tint in
  CSS: `background-color: var(--color-accent-muted)`); assistant rows as `ChatMessage sender="assistant"` holding
  `Markdown`; notice, compaction and escalation as `ChatSystemMessage`; thinking as `Collapsible` (trigger "Thinking…"
  with `Spinner size="sm"` while streaming, open; "Thought" after, closed); plan as a list with a `StatusDot` per
  step (`success` done, `accent` in progress, `neutral` to do) and the hidden status words kept.
- Produces: tool rows keep `data-kind="tool"`; a row with more is a `Collapsible` whose trigger holds the cells; a
  row without is a plain row with the same cells and a same-width empty slot where the chevron would be. Status is
  `Spinner size="sm"` while running, `StatusDot` `success` or `error` after, each with its label. Name, label,
  detail and time cells truncate with an ellipsis.
- Produces: `CodeBlock({ text, lang })` unchanged in props: a card surface, Astryx code font and syntax tokens, the
  quail highlighter kept, and a copy `IconButton` (label "Copy code") that writes `text` to the clipboard.
- Produces: `ApprovalCard` props unchanged: an Astryx `Card` with a status-coloured border by risk (warning for
  medium, error for high), Yes (`primary`), Always and This project (`secondary`), No (`destructive`); the key
  handling, feedback and edit flows unchanged.
- `BusyLine`: `Spinner size="sm"` and "Working" with the turn count; the twilight `FlowText` goes.
- Produces: CSS for `.md` (the Markdown renderer's root) in the Conversation section: Astryx body and heading type
  tokens, list and table spacing, inline code on `--color-background-muted` in the code font, links in
  `--color-text-accent`. `markdown.tsx` logic (`safeHref`, no images, no raw HTML) is untouched.

- [ ] **Step 1: Update the tests first.** Keep every behavioural assertion (grouping, which rows open, the newest
  row's output, statuses as words, approval buttons and keys, plan step words). Drop old class-name assertions.
  New: a tool label of 200 characters renders in a cell with the truncating class; the copy button exists with
  label "Copy code"; `BusyLine` root is `class="busy-line"` with `role="status"`.
- [ ] **Step 2: Run** `npx vitest run test/web-transcript.test.ts test/web-approval.test.ts test/web-busy.test.ts test/web-markdown.test.ts` and see the new cases fail.
- [ ] **Step 3: Implement** as in Interfaces. Remove the imports of `PixelStatus`, `Shimmer`, `Twinkle`, `FlowText`,
  `bands`, `frame` from these files (Task 9 deletes the files).
- [ ] **Step 4: Run the tests and see them pass**, then `npm run check`.
- [ ] **Step 5: Commit** `feat(web): conversation rows, approvals and code blocks on Astryx`.

---

### Task 8: Conversation frame, composer, status line, prompts and the empty conversation

**Files:**
- Modify: `web/src/views/Conversation.tsx`, `web/src/views/Composer.tsx`, `web/src/views/StatusBar.tsx`,
  `web/src/views/PromptDialog.tsx`, `web/src/views/Brand.tsx`
- Modify: `web/src/app.css` (Conversation and Composer sections)
- Test: `test/web-dock.test.ts`, `test/web-composer.test.ts`, `test/web-brand.test.ts`, `test/web-pages.test.ts`
  (PromptDialog cases only)

**Interfaces:**
- Consumes: `Transcript`, `BusyLine` (`class="busy-line" role="status"`), `Bird`.
- Produces: `Conversation` props unchanged. Layout: a centred column `max-width` about 52rem, full height, flex
  column, holding `ChatLayout` (`composer` = the composer, `emptyState` = `EmptyConversation`).
- Produces: `EmptyConversation({ version, mode, model, cwd, onPick })` in `Brand.tsx` (replaces `BrandCard`):
  `Bird size="lg"`, "quail v{version}", one line `mode · model`, the folder (each left out when unknown, folder
  truncated from the start), the line "Ask quail something, or type / for commands.", and `Suggestions`.
  `Suggestions({ onPick, disabled })` keeps its props and `SUGGESTIONS`, drawn as Astryx list rows.
  `BrandCard` and `BrandMark` are deleted.
- Produces: `Composer` props unchanged. Try `ChatComposer` first: `value`/`onChange` controlled by quail's text,
  quail's textarea and menus in the `input` slot via `useChatComposerContext`, the image button in `headerActions`,
  Send/Stop through `sendButton`/`isStopShown`/`onStop`, `StatusBar` in `footerActions`. If quail's keys
  (`composerKey`: send, queue while busy, recall, menu pick and close) cannot run inside that contract, keep quail's
  composer element styled with Astryx tokens to look like `ChatComposer`, and say which in the report. Either way
  the textarea keeps `aria-label="Message"` and both placeholders; the menus keep their labels "Commands" and
  "Files".
- Produces: `StatusBar` props unchanged: mode as `Badge` with the purple tint, model as ghost `Button` (opens
  /model), auto as a toggle with its on/off state, plan as `Badge`, context use as text.
- Produces: `PromptDialog` props unchanged: an Astryx `Card` above the composer, search `TextInput`, items as list
  rows, the same keys; `filterPickItems` unchanged.
- Jump to latest: `ChatLayout`'s scroll button and auto-scroll when they follow new output only while at the end
  (check by scrolling up in a long transcript); else keep quail's `atEnd` logic and button.

- [ ] **Step 1: Update the tests first.** Keep behaviour: placeholder texts, `aria-label="Message"`, busy and waiting
  states (as data attributes or classes on the composer root: `data-busy`, `data-waiting`), menus, queue list,
  attachments, Send/Stop, the welcome showing version, mode, model, folder and suggestions only when empty, the busy
  line hidden while an approval waits. Replace the pixel counts in `web-brand` with one `pixel-sprite` and no
  `pixel-wordmark`, `pixel-egg` or `step-gradient`. Drop `not.toMatch(/\sstyle=/)` where Astryx sets inline custom
  properties.
- [ ] **Step 2: Run** `npx vitest run test/web-dock.test.ts test/web-composer.test.ts test/web-brand.test.ts test/web-pages.test.ts` and see them fail.
- [ ] **Step 3: Implement** as in Interfaces.
- [ ] **Step 4: Run the tests and see them pass**, then `npm run check`.
- [ ] **Step 5: Commit** `feat(web): conversation layout and composer on Astryx`.

---

### Task 9: Clean up, document, verify, land

**Files:**
- Delete: `web/src/pixel/Wordmark.tsx`, `Egg.tsx`, `StepGradient.tsx`, `Shimmer.tsx`, `Twinkle.tsx`, `FlowText.tsx`,
  `PixelStatus.tsx`, `bands.ts`, and `frame.ts` if unused; `InlineField` in `page.tsx` if unused
- Modify: `test/web-pixel.test.ts` (keep Sprite and icon cases only), CHANGELOG.md, README.md (if it describes the
  web look), `docs/web/browser-contract.md` (if it names the old styling)

- [ ] **Step 1:** `grep -rn "pixel/\(Wordmark\|Egg\|StepGradient\|Shimmer\|Twinkle\|FlowText\|PixelStatus\|bands\|frame\)" web/src test` returns nothing outside the files being deleted; delete them and their tests.
- [ ] **Step 2:** `npm run check` green.
- [ ] **Step 3:** Build into a scratch folder and run `quail web` with throwaway `HOME`, `QUAIL_CONFIG_DIR`,
  `QUAIL_DATA_DIR`, `QUAIL_PROJECTS_DIR`; enrol with a Playwright virtual authenticator; screenshot New,
  Conversations, Projects, Memory, Settings, Health, an empty and a filled conversation, an approval and sign-in at
  2560×1440, 1440×900 and 390×844, dark and light. Fix what is misaligned (in the owning file) before landing.
- [ ] **Step 4:** CHANGELOG under `## [Unreleased]`: "The browser app has a new look on Meta's Astryx design system:
  neutral greys with quail's purple, a proper sidebar, and pages that line up on a wide screen."
- [ ] **Step 5:** Commit `chore(web): remove the twilight pixel pieces the browser no longer draws` and
  `docs(web): …`; fast-forward `main` to `web-astryx`.
