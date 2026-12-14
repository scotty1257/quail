# Covey: quail's design system

Status: written for review on 2026-12-13. The mockups beside this file are part of the spec:
[screens.html](2026-12-13-covey-mockups/screens.html) is the reference for colour, type and shape, and
[conversation.html](2026-12-13-covey-mockups/conversation.html) is the reference for motion. Open them from the repository
so the fonts in `web/fonts` load.

## Intent

quail's web page is Astryx's neutral theme with a purple accent dropped in, and the README says as much ("neutral greys
with quail's purple"). The terminal has its own violet palette, so the two surfaces don't read as one product, and almost
every colour in both is a stock Tailwind value (`#7c3aed` is violet-600; the twilight's stops are Tailwind's sky,
fuchsia, pink and orange). quail already has an identity of its own: the pixel quail, the speckled egg and nest, the
bird's busy words. Covey builds the whole look from that identity, so quail looks like itself everywhere.

Covey takes its colours from the California quail and its egg: slate-blue plumage for actions, warm brown-grey for the
page, a chestnut wash on your messages, the egg's speckle as the busy sign.

## Goals

- One look for `quail web` and the desktop app (which loads the same page), built from quail's bird, egg and words.
- A small set of named values (colours, type, shapes, motion) that every screen uses, with rules simple enough to apply
  to a screen that doesn't exist yet.
- The terminal uses the same colours, so the two surfaces match.
- Motion through the conversation that makes quail feel alive, with a full Reduce Motion fallback.

## Non-goals

- Replacing Astryx. Its components, keyboard handling and screen-reader work stay; Covey is a theme on top.
- Changing what the screens contain or how they're laid out. The pages, sections and controls stay where they are.
- The SwiftUI app in `macos/QuailApp`.

## Anti-goals

Covey has failed, even if it works, if:

- any purple or stock Tailwind value is left in the page or the terminal palette;
- it drifts into the generic generated look: cream page, high-contrast serif and terracotta accent;
- controls are pill-shaped, or pixel-cornered controls carry an outline the stepped corner cuts;
- motion delays reading: a word may fade in as it arrives, never later than it arrives;
- anything moves with Reduce Motion on.

## Constraints

- One user on one Mac; quail web in the cloud serves the same page. No other browsers or platforms to support.
- Astryx 0.7.23 with `@astryxdesign/theme-neutral` as the base. Astryx styles its parts with StyleX atomic classes, so
  stable hooks are its tokens, a few `astryx-*` class names, and the `className`/`xstyle` props every component takes.
- The page's content security policy allows styles and fonts from its own origin only. Fonts ship in `web/fonts` with
  their Open Font License beside them; nothing is fetched from another host.
- Contrast: body text at least 4.5:1 on every background it sits on, hints and non-text marks at least 3:1.
  `test/contrast.test.ts` and `test/web-style.test.ts` already check some of this and grow to cover Covey.
- CLAUDE.md's definition of done applies to each piece: `npm run check` green, a test for new behaviour, a CHANGELOG line,
  a commit on `main`.

## Approaches

**How deep.** Three depths were considered:

1. quail's own theme on Astryx: its own colours, type, shapes and motion, with Astryx's components kept. **Chosen**: the
   smallest change that gives quail its own look, and it keeps the accessibility work Astryx does.
2. quail's own components in place of Astryx: full control, but 49 components to rebuild and re-test.
3. Shared values only: unify the terminal's and the page's colours without a new direction. Cheapest, but the page would
   still look like Astryx.

**Which look.** Three directions were mocked up with the same conversation:

- Dawn and dusk: the twilight gradient as a banded horizon, the light theme a dawn sky and the dark theme a dusk one.
- Terminal twin: the page as a typeset terminal, no bubbles, filled panels and stepped pixel corners.
- Covey: the bird's own colours, quail's answers in a reading serif with no bubble.

**Chosen:** Covey, with Dawn and dusk's body text (Instrument Sans) and Terminal twin's pixel-cornered answer list, plus
motion. Later rounds made both themes warmer, gave every button pixel corners, and lightened the type.

## The design

### Colour

Each name is a role. The light and dark values are final; contrast was measured with WCAG's formula.

| Role | Light | Dark | Used for |
|---|---|---|---|
| page | `#e8e5e0` | `#1a1815` | The page behind everything |
| side | `#dedad3` | `#141210` | The sidebar and the phone's menu sheet |
| surface | `#f6f4f0` | `#24211d` | The composer, cards, the approval, popovers, setting rows |
| code | `#ebe7e1` | `#1f1c18` | Code, chips, toggles that are off, secondary buttons |
| sel | `#d4cec5` | `#2f2a24` | The selected row in a list, a pressed control, button hover |
| hover | ink at 6% | ink at 6% | Hover on rows |
| line | `#d3cdc4` | `#38322b` | Field outlines, dividers, a switch that is off |
| ink | `#26221e` | `#ece7df` | Text |
| muted | `#5d564e` | `#a29889` | Secondary text, hints, icons |
| accent (plumage) | `#2f5288` | `#9ab6e0` | Primary buttons, selected choices, switches that are on, links, focus |
| on-accent | `#ffffff` | `#1a1815` | Text on accent |
| you (chestnut) | `#f0dccd` | `#4a3128` | Your message bubble |
| danger | `#9a2f22` | `#ef9c86` | Delete and other destructive buttons, errors, removed lines |
| ok | `#2f6f4a` | `#9fd1ae` | Saved notices, added lines, a local model's mark |
| toast / on-toast | `#26221e` / `#f4f1ec` | `#ece7df` / `#1a1815` | Notices and the selection bar, inverted |

Risk colours mark tool calls and approvals, as the terminal's do today:

| Risk | Light | Dark |
|---|---|---|
| Reads (safe) | `#2f5288` | `#9ab6e0` |
| Network | `#2f6f5a` | `#8fcbb0` |
| Writes | `#8a5a12` | `#e3b46a` |
| Runs code (exec) | `#8f3320` | `#ec9a83` |

Measured contrast: ink is 10:1 or more on every background in both themes. Muted is 4.6:1 or more everywhere except on
your bubble in the dark theme (4.2:1), so no muted text goes inside your bubble. The accent reaches 5:1 or more as text in
both themes. In the light theme the network, writes and ok colours reach 4.7:1 on the page and 5.4:1 on the surface, but
only 3.8:1 on `sel`: use them as text on page and surface only, and as marks anywhere.

The egg: shell `#efe3cc` (light, with a `#cdbb98` hairline so it shows on the pale page) and `#e9dcc4` (dark); speckle
`#4a3226` and `#3b2a20`.

### The bird

The pixel quail keeps its drawing (`SPRITE` in `src/art/sprite.ts`, and the larger home quail in `web/src/pixel/quail.ts`)
and is recoloured as a real California quail: slate-blue back and breast, dark topknot, white face stripe, black throat,
buff belly with chestnut scallops. Its colours come from the theme, so it changes with light and dark. Starting values,
by the sprite's letters:

| Part | Letter | Light | Dark |
|---|---|---|---|
| Topknot | k | `#2e2622` | `#6b584a` |
| Crown | h | `#7d6b5b` | `#9a8572` |
| Brow and throat ring | w | `#fbf8f2` | `#f4efe6` |
| Eye and throat | e, f | `#1b1614` | `#0f0d0c` |
| Beak and legs | b, l | `#3a302a` | `#8a7a6c` |
| Back and flank | g | `#5f7290` | `#7d90ad` |
| Flank streaks | z | `#c8d2df` | `#d5dde8` |
| Breast | B | `#7f90a8` | `#9aabc3` |
| Tail | t | `#44536a` | `#5d6d86` |
| Belly | s | `#efe3cc` | `#e9dcc4` |
| Belly scales | S | `#9a4b2c` | `#c0673f` |

The favicon (`web/icon.svg`), the web app manifest's colours, the home quail, the nest and the wordmark follow.

### Type

| Use | Face | Size and line | Weight |
|---|---|---|---|
| Home greeting | Literata | 34px / 1.2, tracking −0.02em | 450 |
| Page titles (Conversations, Memory, Settings) | Literata | 28px / 1.2, tracking −0.015em | 450 |
| Conversation title, the brand | Literata | 21px / 1.25, tracking −0.01em | 500 |
| Section headings (settings, memory kinds, day groups) | Literata | 18, 16 and 15px | 500 |
| Reading text: quail's answers and yours | Instrument Sans | 15px / 1.6 | 400 |
| Interface: rows, buttons, fields | Instrument Sans | 14px (Astryx's size) | 400; labels and selected items 500 |
| Hints and secondary text | Instrument Sans | 13 to 13.5px | 400 |
| The busy word ("Pecking…") | Instrument Sans italic | 14.5px | 500 |
| Code, commands, config keys | JetBrains Mono | 12.5px / 1.55; inline at 0.86em | 400 |

Nothing in the page is heavier than 500 except the send arrow. Literata replaces Besley, which leaves quail. Literata ships
like Besley does now: the latin variable roman file only, with its licence, in `web/fonts`.

### Shape

**The rule: anything you press or choose has stepped pixel corners; anything that holds words is round.**

Pixel-cornered: every button (New conversation, primary and secondary buttons, icon buttons, send, attach), segmented
controls (mode, theme, memory capture), toggles and filter chips, the project and model buttons, menus and popovers and
their selected row, the selected row in the sidebar and in Settings' section list, switches, tick boxes, the approval's
answer list.

Round: message bubbles (20px, with a 6px corner on the speaker's side), the composer (22 to 24px), cards and the
approval card (18px), notices and the selection bar (14px), list rows (12px), text fields (10px), inline code and tags (4 to
6px). No pills: nothing is fully rounded except the avatar.

Three corner sizes, each a clip-path polygon:

- **Large** (3px steps, 6px deep): controls 28px tall or more, such as menus, popovers, chips, segmented controls and
  the approval's answer bar.
- **Medium** (2px steps, 4px deep): buttons, sidebar rows, switches, icon buttons.
- **Small** (one 2px notch): tick boxes and anything 18px or smaller, where a deeper step reads as a circle.

Three rules that follow from clip-path:

- Pixel controls are filled, never outlined: a stepped corner cuts an outline. A control that needs a border (the tick
  box) draws it as a filled shape with a smaller shape inside.
- The focus ring on a pixel control is an inset 2px ring in the accent colour, since clip-path would cut an outline.
  Round things keep the usual outline.
- An edge marker (such as the chestnut edge on a newly remembered fact) only sits on a square side: that side loses its
  rounding.

Pixel-cornered things can't cast a box shadow; a popover casts its shadow with a drop-shadow filter on a wrapper.

### Motion

**The rule: soft things glide, pixel things snap.** Round things move on a smooth ease. Pixel things move in whole
steps. With Reduce Motion on, nothing moves: everything appears in its final state, and only text changes (such as the
seconds counting up).

| Moment | What happens | Timing |
|---|---|---|
| You send | The send button dips; your message lifts out of the composer and settles | Dip 220ms; rise 18px over 280ms, soft |
| Quail works | In the busy line, the egg's speckles appear one at a time and fade; the egg wobbles once a cycle; the busy word shimmers; the seconds count up | Speckles every 0.35s on a 2.8s cycle; shimmer 2.2s |
| The quail pecks | While the conversation on screen is working, the pixel quail in the sidebar's heading (the top bar's on a phone) bobs its head two art pixels | 1.6s cycle, `steps(1)` |
| A step lands | Each file read or command run drops into the list with a small hop | 240ms, 7px drop with 1px overshoot |
| The answer arrives | Each word fades in as it arrives from the model | 200ms fade per word, never delayed past its arrival |
| Code, cards, notices | Rise into place | 280 to 320ms, 6 to 12px, soft |
| Approval answers | The bar jumps between answers; your pick blinks twice; the question folds into one line ("Allowed …") | Move 150ms `steps(3)`; blink 440ms; fold 260ms soft |
| Menus and popovers | Snap open and shut | 150ms open, 120ms shut, `steps(3)` |
| Segmented controls, list highlights | The bar jumps to the new choice | 150ms `steps(3)` |
| Switches | The square thumb moves a pixel at a time | 140ms `steps(4)` |
| Tick boxes | The tick draws in two strokes | 160ms `steps(2)` |
| A long task finishes | In place of the busy line, the egg wobbles, its cap lifts away and a pixel chick pops up beside "Done in 41.0s" (worded by the terminal's `duration()`); the line fades out a few seconds later | Wobble 700ms; cap 480ms soft; chick 260ms `steps(2)` |
| Home's quail | Pointing at it or pressing it: it hops, and its bubble says one of its lines from `web/src/chirp.ts`, as today | Hop 520ms `steps(5)`; bubble 1.9s |

The soft ease is `cubic-bezier(0.2, 0.8, 0.2, 1)`. Fades out take 160ms.

**One egg.** The existing pixel egg (`web/src/pixel/Egg.tsx`, `src/art/egg.ts`), recoloured, is the only egg. The mockups
draw it as a smooth shape for speed; the build keeps the pixel art, so the speckles, wobble and hatch happen in art pixels
(the cap is the egg's top rows, the chick a few pixels). The egg in the chat area's top corner (and on the sign-in card)
stays still: it no longer spins all the time, so the busy line's egg is the only one moving. The busy line's egg replaces its
braille spinner. The thinking line and a running tool's name use the busy word's shimmer in ink and muted, in place of
the twilight `Twinkle`, `Shimmer` and `FlowSpinner` colours.

**The hatch is live only.** It plays when a turn that ran at least one tool ends after more than 20 seconds, timed from
the page's own clock since the busy line appeared. Nothing is added to the transcript or saved, and the engine and
protocol don't change. A quick answer ends as today.

### The approval

The web approval looks like the terminal's numbered answer list: the command, its risk, and the answers its frame offers
(exactly those, labelled as today), with a pixel bar on one answer. On a phone each answer is 36px tall.

The keys stay as the web has them, because they guard against a hurried Enter (`approvalKey` in `web/src/approval.ts`):
plain Enter never allows, Cmd or Ctrl+Enter allows once, Escape says no, all from anywhere on the page, and the composer
keeps its focus and its arrow keys. The answers are in the terminal's order, with No last, and the bar starts on the first, as in the terminal
(Yes, or for a plan "Yes, and auto-approve edits"). It follows the pointer and keyboard focus:
Tab moves into the list, and the arrow keys move the bar only while focus is in the list. A click, a tap, or Space or
Enter on a focused answer answers at once: the bar blinks twice on it and the question folds into one line.

### The terminal

The terminal takes the same palette: `DARK_PALETTE` and `LIGHT_PALETTE` in `src/art/palette.ts` get Covey's values
(text from ink, muted, panels from surface and code, the status bar from side, accent from plumage, accent2 from
chestnut, ok, warn and err from ok, writes and danger), and the risk colours in `src/ui/theme.ts` take Covey's. The
twilight gradient is retired everywhere: the header card, wordmark, spinner and input bar pulse use a Covey ramp from
slate-blue through blue-grey and buff to chestnut instead.

quail never paints the terminal's background. The owner sets their terminal app's profile to Covey's page colour
(`#1a1815` dark, `#e8e5e0` light), and the terminal's colours and contrast tests are tuned against those two
backgrounds. The README says to set them.

The `theme.accent` and `theme.accent2` settings go, with their entries in Settings, the config template and the README:
Covey is the one look and `palette.ts` its one source, and a set value would bring purple back. The owner's config sets
neither.

### How it's built

- `src/art/palette.ts` holds the Covey palette for both themes and is the one source of truth, as it is today for the
  terminal and the browser's art.
- `web/src/astryx.css` maps Covey onto Astryx's tokens: `--color-background-body` from page, `-surface`, `-card` and
  `-popover` from surface, `-muted` from code, `--color-border` from line, `--color-text-primary` and `-secondary` from ink
  and muted, the accent family from plumage, `--color-overlay-hover` and `-pressed` from hover and sel, error, success,
  warning and info from danger, ok, writes and plumage, `--font-weight-semibold` to 500, `--font-family-display` to
  Literata, and the radius tokens to the round sizes above. The syntax colours are retuned for the warm backgrounds.
- A test checks that every colour in `astryx.css` matches `palette.ts`, and the contrast tests cover the new values.
- Pixel corners are three utility classes in `app.css` (large, medium, small), passed by quail's React code through
  the `className` prop of the Astryx components that need them. Where an Astryx part isn't reachable that way, its
  `astryx-*` class is the hook, as `app.css` already does for the sidebar and switches.
- The motion lives in quail's own components (the busy line, the egg, the bird, the approval list, message entry), using
  the Web Animations API or CSS, each with its Reduce Motion path.

## Calls made in the design

Decided by the owner: theme on Astryx; Covey's colours; Instrument Sans for body text; the terminal's numbered pixel
answers; motion through the turn, keeping all seven moments shown in the motion mockup; warmer themes; pixel-cornered
buttons including New conversation; no outlines on pixel controls; edge markers only on square sides; lighter type; the
owner sets the terminal's background to Covey's page colour in their terminal app, and quail never paints it.

Made by the designer, for the owner to overrule:

- Titles stay in Literata; only body text changed to Instrument Sans.
- Quail's answers have no bubble; only yours does.
- The bird is recoloured as a California quail.
- The twilight gradient is retired in the terminal as well as the page.
- Text fields and notices are rounded rectangles, not pills.
- The egg hatches, live only, when a turn that ran at least one tool finishes after more than 20 seconds; a quick answer
  doesn't hatch anything.
- One egg: the corner egg stops spinning, and the busy line's pixel egg replaces the braille spinner.
- No title row is added above a conversation on a desktop: the pixel quail that pecks is the one in the sidebar's
  heading. The mockups' title rows are illustration only.
- The web approval keeps its present keys (plain Enter never allows); only its look follows the terminal.
- The `theme.accent` and `theme.accent2` settings are removed.
- Home's quail keeps all its lines; "Chi-ca-go." is already one of them.

## Left to the builder

- Which Astryx part each pixel class lands on, component by component, and any part that needs a wrapper instead.
- The syntax-highlighting colours, the Covey ramp's exact stops for the terminal, and the terminal's `faint`, `think`
  and header card colours, within the contrast rules above.
- Whether the web tokens are written by hand and checked by a test, or generated from `palette.ts` at build.
- How `app.css` is reorganised, and the order the work lands in.
- Downloading Literata's latin variable file and its licence into `web/fonts`.
