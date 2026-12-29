# Mermaid flowcharts in answers

Approved by the author on 2026-12-29.

## Why

A model asked for a flowchart writes a ` ```mermaid ` block, and quail shows its source. The author should see the
drawing, in the terminal, on `quail web` (and so in the iPhone app, which shows that page) and in the desktop app.

## What it does

- **Web and desktop.** A closed `mermaid` block that holds a flowchart is drawn in place of its code, in the light or
  dark theme's colours. Its buttons switch between the drawing and the source, and copy the source. A drawing wider
  than the answer scrolls sideways.
- **Terminal.** The drawing is box-drawing characters in the panel a code block uses. One wider than the panel shows as
  source, with a line that says why.
- **While streaming,** the source shows until the block closes; then the drawing takes its place.
- **Anything that can't be drawn** (a mistake in the chart, another diagram type) shows as source, as today.

## Limits

- Flowcharts only. Other diagram types can be added one at a time, each its own Mermaid package.
- Shared pages and the Swift Mac app keep showing source.
- No system prompt or tool change: the cache prefix stays as it is.

## Constraints

- The page's Content-Security-Policy does not change. The SVG is shown through `<img>`, where no script runs and
  nothing loads, so what the model writes in a chart can't act on the page.
- The web client fetches Mermaid (about 250 KB compressed) only when the first flowchart appears, as its own entry like
  terminal.js. The terminal loads it lazily too, so starting quail costs nothing more.
- Mermaid's `render` is async and the terminal's Markdown is drawn synchronously, so drawings are kept once made and
  the answer is drawn again when one is ready.

## Approaches

1. **Mermaid 13 with only the flowchart package (picked).** One library draws SVG and terminal text, with no DOM. Its
   13.0.0 is two weeks old and its README still says beta, so the exact version is pinned.
2. **Mermaid 12.** Needs a browser DOM, so the terminal would need a second library.
3. **beautiful-mermaid.** Draws both, but has had no release since February 2026.

## Left to the builder

Names, where the drawings are kept and how many, and the look of the buttons, following CodeBlock's.
