# UI polish, round one: design

Date: 2026-12-15. Mockups: `.superpowers/brainstorm/37613-1797385609/content/round1.html`, `round2.html`.

## Why

The author's own walk through the app (desktop and `quail web` share one page, `web/src`) found it heavy and a little
off: a big logo jammed against the top, borders everywhere, a chat column that doesn't line up with the composer,
round tooltips in the wrong font, a modal model picker, choppy motion. This round makes it feel finished. Success is
the author opening the app and not noticing any of the things on the list.

## Goals

1. **Logo.** Smaller in the wide sidebar (about 26px tall, from 48px) with clear space above it, about 18px, so it no
   longer touches the top edge. The large Q shrinks relative to "uail" (`web/src/logo.ts` draws it; the word form gets a
   smaller Q).
2. **No borders between areas.** Drop the sidebar's right border (`app.css` ~735). The sidebar is a step lighter than
   the chat area; the chat area is a step darker than today. Dark: sidebar tint `#24211d`-ish, chat `#161411`-ish.
3. **Glass sidebar.** The window already has macOS sidebar vibrancy (`electron/windows.ts`); `app.css` paints the
   sidebar at 98%. It goes to **78%** so a hint of the desktop shows through. A browser keeps the same colour solid.
4. **One column.** Messages use the composer's width and edges exactly, in a conversation and on home.
5. **Top-right controls.** Terminal, Share and the egg sit 14px apart (from 4px).
6. **Terminal.** No padding or inset frame: the terminal fills its pane to the window's edges and bottom, with a thin
   header strip (cwd, attach, close).
7. **Composer.** Border a little darker (dark: about `#2a2621`). It is raised: a lighter fill than the chat and a
   deeper, softer, layered shadow, so it floats above the conversation.
8. **Tooltips.** Instrument Sans semibold, 12px, 6px corner radius. They follow the theme: a dark tip in dark mode,
   a light tip with a hairline and soft shadow in light mode, like the menus.
9. **Chat font.** Message text (assistant replies and the user's bubbles) is set in **Schibsted Grotesk**, bundled as
   a woff2 under `web/fonts` with its OFL file, as the other three faces are. Instrument Sans stays the interface
   face; JetBrains Mono stays the code face; Literata leaves the chat.
10. **Home tiles.** The suggestion tiles get a soft two-layer drop shadow so they lift off the page instead of sitting
    under the composer.
11. **Model picker as a menu.** No dialog. Clicking the model name opens a popover anchored to that button (below it,
    or above when there's no room, as at the composer), keeping the filter box and the Local, Remote, Lab and Cost
    filters and the keyboard behaviour. Same for home, a conversation and Settings.
12. **Lab logos.** Each row shows its lab's mark in brand colour, 20px, left of the name, centred on the row. The labs
    are the ones `labOf` knows (`src/interaction/models.ts`): qwen, google, anthropic, openai, meta-llama, mistralai,
    deepseek, nousresearch, nvidia, microsoft, ibm-granite, x-ai, moonshotai, z-ai, plus any other vendor OpenRouter
    names that we have a mark for.
13. **Typography pass.** Secondary text gets smaller and quieter where it competes with content.
14. **Motion.** Opening and closing of popovers, menus, tooltips and the sidebar fold is smooth: transform and opacity
    only, short durations, one easing curve, no layout properties animated.

## Calls made without an answer (the author can overrule)

- **Light mode** follows the same rule: the sidebar (frosted, near white) is lighter than the chat, which becomes a
  slightly deeper warm beige than today.
- **Unknown lab** (Ornith, Flint, Inkling, anything `labOf` calls `unknown`): a neutral placeholder circle in the
  muted colour, so the names still line up.
- **Typography targets:** the top bar title stays 14px but its mode/project facts drop to 11px; the sidebar's
  "Today / Last 7 days" labels go to 11px; message times, the context counter and the "Searched the web" line go to
  11–12px muted. Home's greeting stays the largest text. Shown as a before/after during implementation.
- **Choppy motion targets:** popovers/menus/tooltips (Astryx's enter animation) and the sidebar collapse. Streaming
  text and page changes are out of scope unless the author names them.

## Non-goals

- No layout changes beyond the list (no new sidebar features; the author struck that).
- No change to the terminal (Ink) interface.
- No change to the macOS SwiftUI app (`macos/`).

## Anti-goals

- Anything that changes the cache prefix or the engine: this is page CSS and components only.
- Logo marks fetched at runtime from the web. They ship in the bundle.
- Contrast falling under what `test/web-style.test.ts` measures today.

## Constraints

- Colours live in `web/src/astryx.css` as tokens (light-dark pairs); `app.css` uses tokens only. The style test checks
  tokens against `src/art/palette.ts`, so new colours go into the palette too.
- Lab marks are SVG paths in one module (e.g. `web/src/labs.ts`), taken from an openly licensed icon set (Lobe Icons,
  MIT) with the licence noted. No new runtime dependency.
- Fonts are bundled, never loaded from Google.
- Definition of done in CLAUDE.md: tests (layout and picker logic pulled into pure functions where it can be), CHANGELOG
  line, commits on `main`.

## Approaches

One sensible way, since everything already lives in one shared page: CSS and token changes in `app.css` /
`astryx.css`, the picker moved from Astryx `Dialog` to an anchored popover in `ModelPicker.tsx`, a lab-mark module,
and one bundled font. The alternative of a separate theme layer or a desktop-only stylesheet was rejected: the web and
desktop pages should look the same, and the glass already degrades to solid in a browser.

## Left to the builder

Exact shadow values, the popover's max height and width, tooltip delay, and the motion durations and curve, within
the goals above; the mockups are the reference.
