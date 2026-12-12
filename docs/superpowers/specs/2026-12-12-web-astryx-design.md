# quail web on Astryx: design

Date: 2026-12-12. Approved in conversation: "Yes, run with it".

## Intent

The browser client (`web/`, served by `quail web`) looks wrong on the author's large monitor: every page is a fixed
column of about 760px in the middle of the window, some parts escape that column (the suggested prompts on New sit
left of it), headings and buttons are monospace while fields are sans, and a conversation is a thin strip with about
1,000px of empty space on each side. The author wants the whole browser app on Meta's Astryx design system
(`@astryxdesign/*`, github.com/meta/astryx), so it reads as one coherent, well-made product. They keep **the pixel
bird** and want **just some purple contrast** on an otherwise neutral look.

## Goals

- Every page of the web client is built from Astryx components on the Astryx neutral theme.
- Purple appears only where it means something: the primary button, the selected page in the sidebar, the focus
  ring, links, the owner's own messages, the mode label. Everything else is neutral grey.
- Every page aligns: one left edge per page, the heading lines up with its content, and nothing floats.
- It looks right at 2560×1440, at 1440×900 and on a phone (390×844), in dark and in light.
- Behaviour is unchanged: routes, keyboard shortcuts, slash commands, @-file completion, image attach, queueing,
  approvals and their keys, prompts, notifications, theme setting, drafts, recent list, phone title.

## Non-goals

- Changing the terminal UI, the Mac app, `src/art` (the terminal still uses the twilight art), or the protocol.
- New features. Icons in the nav (Astryx's built-in icon set has no fitting nav glyphs; adding an icon library is
  not worth a dependency).
- Supporting browsers older than Astryx's Tier 2 (Safari 17, Chrome 114). The author uses one Mac and one phone.

## Anti-goals

- A half-adopted look: Astryx components next to leftover twilight styling.
- Losing the safety properties of the client's Markdown (links only http, https and mailto; images as alt text; no
  raw HTML).
- Purple everywhere. If it is not one of the six places above, it is grey.

## Constraints

- One user, one 48 GB Mac, plus `quail web` on Fly.io serving the same client. React 19, esbuild bundle
  (`scripts/web-build.mjs`), tests render views with `renderToStaticMarkup` in Node (checked: Astryx renders there).
- Definition of done in CLAUDE.md: `npm run check` green, tests for new behaviour, CHANGELOG line, commits on main.
- `test/web-build.test.ts`: the client imports only `src/interaction`, `src/desktop/protocol` and `src/art` from
  the engine. Still holds.
- New dependencies need their reason in the commit body.

## Approaches

1. **Full adoption (picked).** Install `@astryxdesign/core`, `@astryxdesign/theme-neutral` and the
   `@stylexjs/stylex` runtime, rebuild each view from Astryx components, and keep quail's own CSS to a short file of
   token overrides and the few layouts Astryx has no component for. This is what the author asked for: one system,
   maintained upstream, with an app frame, a chat layout, forms and dialogs already solved.
2. **Astryx CSS over quail's markup.** Load the theme and token CSS, keep quail's hand-built markup and restyle it
   with Astryx tokens. Smaller diff, but the layout bugs live in quail's own CSS, which would stay, and nothing uses
   the components.
3. **Imitate the look, no dependency.** Rebuild quail's CSS to look like Astryx neutral. Honours CLAUDE.md's
   preference for few dependencies, but is not using the design system, and every fix stays quail's to maintain.

## Decisions

### Packages and build

- `@astryxdesign/core@0.7.23` and `@astryxdesign/theme-neutral@0.7.23`, pinned exactly (Astryx is in beta), plus
  `@stylexjs/stylex@^0.19.0` (Astryx's peer: its compiled components call the StyleX runtime). They go in
  `devDependencies` next to `react-dom`: only the browser bundle uses them, and the Docker build stage runs a full
  `npm ci`. The commit body says why (the author asked for Astryx; it supplies the app frame, chat layout, forms and
  dialogs the client was hand-building).
- Do not run `astryx init`: it writes into CLAUDE.md. The CLI is used through `npx @astryxdesign/cli` for docs only.
- `scripts/web-build.mjs`: target `['es2022', 'safari17']`, and `loader` gains `'.woff2': 'file'` so the theme's
  Figtree fonts are bundled beside `app.css` (the server already serves `.woff2` as `font/woff2`).
- Bundle grows from about 360 KB to about 1.4 MB of JS and 37 KB to about 350 KB of CSS (measured in a spike). One
  user, fine.

### Theme

- Stylesheet order in `web/src/app.css`: `@astryxdesign/theme-neutral/fonts.css`, `@astryxdesign/core/reset.css`,
  `@astryxdesign/core/astryx.css`, `@astryxdesign/theme-neutral/theme.css`, then quail's own rules.
- The root renders `<Theme theme={neutralTheme} mode={theme}>` with the built theme
  (`@astryxdesign/theme-neutral/built`). `mode` comes from quail's existing `web/src/theme.ts` (dark by default,
  light by choice, kept in this browser), which still sets `html[data-theme]` (the neutral theme CSS keys on it) and
  the theme-color meta. `THEME_COLOR` changes to the neutral body colours.
- Purple: one block in `app.css` overrides the accent tokens on `[data-astryx-theme]` with `light-dark()` pairs
  taken from `src/art/palette.ts` (light accent `#7c3aed`, dark accent `#b794f6`): `--color-accent`,
  `--color-accent-muted`, `--color-on-accent`, `--color-text-accent`, `--color-icon-accent`. The focus ring follows
  `--color-accent` by default. Values in the spike: on-accent white / `#1a1625`, text-accent `#6d28d9` / `#c9aefa`,
  muted at about 14% / 20% alpha.
- The six purple places: primary buttons (Astryx's primary variant uses the accent), the selected SideNav item
  (`.astryx-side-nav-item[data-selected]`: accent-muted background, text-accent text), the focus ring, links
  (text-accent), the owner's message bubble (accent-muted), the mode label (accent-muted badge).

### Frame

- `Shell` becomes Astryx `AppShell` (height `fill`) with a `SideNav`:
  - Header: `SideNavHeading` with heading "quail", `headingHref="/"`, and the pixel bird (`web/src/pixel/Sprite`,
    unchanged art, feathers still follow the theme) as its icon.
  - A section without a visible header: New, Conversations, Projects, Memory, Settings, Health, as `SideNavItem`
    links (`href` from `routePath`, `isSelected` for the current page). Text only, no icons.
  - A "Recent" section with the recent conversations, the open one selected.
- On a phone, AppShell's own mobile drawer replaces quail's hand-built drawer. The phone top bar still shows the open
  conversation's title (today's behaviour), using whatever slot AppShell offers for it.
- The connection notice and page-level errors use Astryx `Banner` in AppShell's `banner` slot.
- Navigation keeps quail's document click handler in `main.tsx` (SideNavItem renders plain `<a href>`).

### Pages

- One page frame for every non-conversation page: an Astryx `Heading` (h1) with any actions beside it, then the
  content, all on one left edge with the same padding. Forms and settings keep a readable width (about 48rem) aligned
  under the heading, never centred in the window; lists and tables may use up to about 72rem.
- **New**: heading, a form row (Mode, Project, Start a conversation as primary, Today's briefing as secondary) built
  from Astryx `Selector`/`Field` and `Button`, and the suggested prompts below it in the same column as Astryx list
  rows. Choosing one still only leaves its text in the composer.
- **Conversations / Projects**: search `TextInput`, rows as Astryx `List`/`Item` (or `Table` where columns help), row
  actions as Astryx `Button`s (ghost; destructive for delete), the existing confirm-before-delete flow kept.
- **Memory**: add-a-fact `Field` + `TextInput` + primary `Button`, search, facts as list rows with the kind as a
  `Badge`, history and profile in `Section`s, same actions as now.
- **Settings**: one `Section` per group; `Selector` for Theme, `TextInput` for text fields, `Switch` for booleans,
  help text through `Field`, "Set in config.toml on the machine" as a `Badge`. Same save behaviour.
- **Health**: checks and stats in Astryx `Table`/`MetadataList`.
- **Sign in, Enroll, Approve**: a centred `Card` with the bird and "quail", the field and the primary button.

### Conversation

- The conversation reads in one centred column about 52rem wide inside AppShell's main area, with Astryx
  `ChatLayout` (composer docked at the bottom in its frosted layer). The spike showed `ChatLayout` needs a flex
  column parent of full height, and its `balanced` density does not cap width on its own.
- Empty conversation: an `EmptyState` with the bird, "quail v…", mode · model and the folder on one quiet line, and
  the suggested prompts. This replaces the twilight header card.
- Rows: the owner's turns as `ChatMessage sender="user"` with a `ChatMessageBubble` (purple tint); replies as
  `ChatMessage sender="assistant"` holding quail's own `Markdown` renderer (kept for its safety rules and tests),
  restyled with Astryx typography and code tokens; notices, compaction and escalation as `ChatSystemMessage`;
  thinking as a `Collapsible` ("Thinking…" with a `Spinner` while it streams, "Thought" after); the plan as a list
  with a `StatusDot` per step and the hidden status words kept for screen readers.
- Tool rows keep quail's rules (`groupBlocks`, `toolHasMore`: a row opens only when there is more to show; the
  newest row carries the last output). Rows that open use Astryx `Collapsible`; rows that don't are plain rows with
  the same columns, so both line up. Status is a `Spinner` while running and a `StatusDot` (success/error) after.
  `ChatToolCalls` is not used: it has no "opens only when useful" rule and no last-output slot.
- Code blocks: quail's `CodeBlock` and highlighter stay (they handle diffs); the block gets Astryx's code font,
  syntax colour tokens, a card surface and a copy `IconButton`.
- Approvals: an Astryx `Card` with the risk shown by status colour (warning, error), the preview in a code block,
  and Astryx `Button`s for Yes (primary), Always / This project (secondary), No (destructive); the existing keys,
  feedback and edit flows are kept.
- Prompts (`PromptDialog`): an Astryx `Card` above the composer with its search `TextInput` and list rows; the same
  keys.
- Busy line: a `Spinner` and "Working" with the turn count, replacing the twilight flow text. Held still while an
  approval waits, as now.
- Composer: Astryx `ChatComposer` as the frame, controlled by quail's own text state, with quail's input
  (slash-command menu, @-file menu, image paste and drop, queue while busy, recall, the key map in `composerKey`)
  in its `input` slot, the image button in `headerActions`, and Send/Stop through its send button and `onStop`.
  If `ChatComposer`'s input contract cannot carry quail's keys, keep quail's composer element and style it with
  Astryx tokens to match `ChatComposer`; the builder decides after trying, and says which.
- Command and file menus: Astryx list styling (like `CommandPalette` items) inside the composer, same keyboard.
- Status line under the composer (`footerActions` if `ChatComposer` is used): mode as a purple `Badge`, the model as
  a ghost `Button` (opens /model), auto as a toggle, plan as a `Badge`, context use as text or a `ProgressBar`.
- Jump to latest: use `ChatLayout`'s own scroll button and auto-scroll if they keep today's rule (follow new output
  only while the reader is at the end); otherwise keep quail's.

### What goes

- From the web client only: `Wordmark`, `Egg`, `StepGradient`, `Shimmer`, `Twinkle`, `FlowText`, `PixelStatus`,
  `bands.ts`, `frame.ts` if nothing else uses it, `BrandCard`/`BrandMark` as they are now, the twilight and card
  tokens, glass and dither, pixel shadows, monospace headings, and most of `app.css`. `Sprite` and `svg.ts` (the app
  icon) stay; `web/icon.svg` stays as it is.

### Tests

- `test/web-style.test.ts` is rewritten for the new stylesheet: the Astryx imports come first in the right order;
  outside the accent block, quail's rules use only tokens (no raw colours); the accent pair comes from
  `src/art/palette.ts`; on-accent text reaches 4.5:1 on the accent and text-accent reaches 4.5:1 on the neutral body
  and surface colours in both modes (read from the built neutral theme's tokens); the theme-color meta matches the
  body colour.
- Tests for removed components go (`web-pixel` keeps the Sprite and icon cases; `web-brand` and `web-busy` change
  with their components).
- Markup tests (`web-pages`, `web-shell`, `web-transcript`, `web-approval`, `web-dock`, `web-composer`) keep every
  behavioural assertion (what is shown, labels, roles, which actions exist, what a click or key does) and drop
  assertions about the old class names.
- New behaviour gets tests: the selected SideNav item follows the route, the empty-conversation card shows the
  version, mode, model and folder, the purple tokens apply in both modes.

### Docs

- CHANGELOG under Unreleased: the browser app's new look (Astryx, neutral with purple, aligned on wide screens).
- README: one line where `quail web` is described, if it describes the look. `docs/web/browser-contract.md`: update
  anything that names the old styling.

## Verification

- `npm run check` green.
- Screenshots of every page (New, Conversations, Projects, Memory, Settings, Health, a conversation empty and with
  messages, tool rows, an approval, sign-in) at 2560×1440, 1440×900 and 390×844, dark and light, from a local
  `quail web` with throwaway config folders and a virtual passkey.

## Left to the builder

- Exact spacing, the column widths within the ranges above, and which Astryx list component suits each page.
- Whether `ChatComposer`'s `input` slot can host quail's input (see Composer).
- Whether `ChatLayout`'s scroll button matches today's follow rule.
- Splitting the work into steps that each leave `npm run check` green.
