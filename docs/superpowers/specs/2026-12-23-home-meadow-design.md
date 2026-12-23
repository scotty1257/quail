# The meadow behind home

Status: written for review on 2026-12-23. [The mockup](2026-12-23-home-background-mockups/index.html), "The meadow", is
the reference for how it looks and moves.

## Intent

The new conversation page is a plain colour. The author wants something interesting and cool moving behind it, in the
spirit of the falling snow in Claude's app but quail's own.

## Approaches

Four were mocked up live: a flock that gathers into the quail, a meadow, contour lines, and a dithered aurora.
**Chosen by the author: the meadow**, with small dark birds in the sky, a sun in the light theme and a moon in the dark.

For drawing it: one canvas in whole art pixels (chosen: it is how the weather card's scene is drawn, and the grass is
thousands of pixels a frame), SVG or CSS (too many moving parts), or a looping video (can't follow the theme, the window
or the pointer).

## What it does

- **Ground:** three layers of grass swaying in gusts, with plum flowers. Home's quail walks across with five chicks.
- **Sky:** 15 small birds cross in a loose flock, flapping and gliding. By day they are near black. By night they are a
  muted grey that shows on the dark page, and black where they pass over the moon.
- **Light theme:** a sun with slowly turning rays, top right, and drifting seeds. **Dark theme:** a cratered moon in the
  same place, stars and fireflies. It follows the theme, not the clock.
- **Pointer:** grass parts and birds veer away from it.
- **Send:** a gust rolls across the grass and the birds take off. It never delays opening the conversation.

## Rules

- It is decoration: hidden from screen readers, never takes a click, and sits behind everything on the page.
- Reduce Motion shows one still picture, with no reaction to the pointer or to sending.
- It stops while the page is hidden and is gone once a conversation opens. It aims for 30 frames a second or fewer; in
  the mockup a frame took about 1 ms.
- The greeting, chips and composer keep their present contrast. The sun, the moon and the birds stay above the column
  or beside it. Where the window is too narrow or short for that, the sky's large parts are left out before the words
  are crowded.
- Settings, Appearance gets a "Home background" switch, on by default and remembered by the browser like the theme.
- No new dependency, and nothing fetched.

## Non-goals

The terminal, the background of an open conversation, real weather or time of day, sounds, and a choice of scenes.

## For the builder

- The scene is a pure function of size, theme, time, pointer and send time, as `web/src/pixel/weatherscene.ts` is, so
  tests can ask what a frame holds without a canvas. It uses the shared clock in `web/src/pixel/frame.ts`, and the
  quail and chick already in `web/src/pixel`.
- The canvas fills home's main area, not its centred column, including beside the desktop app's terminal pane.
- Tests: a frame is the same for the same inputs; Reduce Motion holds still; sun by light and moon by dark; the switch
  removes the canvas and is remembered; the canvas is hidden from screen readers and lets clicks through.
- Also: a CHANGELOG line, a README line for the switch, and a check in the running page in both themes and at phone width.
