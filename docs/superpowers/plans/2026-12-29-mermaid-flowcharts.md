# Mermaid Flowcharts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A closed ` ```mermaid ` flowchart in an answer is drawn, in the terminal, on `quail web` and in the desktop app.

**Architecture:** Task 1 adds the packages and one shared rule for which blocks are flowcharts. Task 2 (terminal) and
Task 3 (web) each load Mermaid lazily behind that rule and fall back to the source. They touch disjoint files and run
in parallel.

**Tech Stack:** `@mermaid-js/mermaid-base` and `@mermaid-js/diagram-flowchart` 13.0.0, marked, Ink, React, esbuild.

**Spec:** docs/superpowers/specs/2026-12-29-mermaid-flowcharts-design.md

## Global Constraints

- Packages pinned to exactly `13.0.0`; never the `mermaid` package, which brings every diagram type (37 MB).
- No change to the page's Content-Security-Policy, a system prompt or a tool schema.
- app.js carries no Mermaid code; the terminal imports Mermaid only once a flowchart block appears.
- Whatever can't be drawn shows as its source, exactly as today. Nothing throws out of a renderer.
- Implementers leave README.md, CHANGELOG.md and PLAN.md to the lead and propose a CHANGELOG line.
- Never run npm in a worktree whose node_modules is a link.

## Review Focus

- A chart that holds terminal escapes, also as entities (`&#27;`): none reaches the terminal (Task 2).
- An empty chart (`flowchart TD` alone) draws an empty text: the source shows (Tasks 2 and 3).
- A resumed conversation, whose answers are printed once before anything could load Mermaid: the chart is drawn (Task 2).
- An answer that streams on after its chart: the later words' fade offsets don't move (Task 3).
- The theme changed while a chart is on the page: it is drawn again in the new colours (Task 3).

---

### Task 1: Packages and the shared rule (lead)

**Files:** package.json, package-lock.json; create `src/util/flowchart.ts`; test `test/flowchart.test.ts`

**Interfaces, produced:** `flowchartSource(token: { raw: string; text: string; lang?: string }): string | undefined`:
the chart's text when the token is a closed fence labelled `mermaid` (any case, words after it allowed) whose first
line that is not blank, a `%%` comment or directive, or front matter starts with `flowchart` or `graph`, and which is
at most `FLOWCHART_MAX` = 20,000 characters. Otherwise undefined.

- [ ] Test each condition through marked's own tokens, then implement, then commit.

### Task 2: The terminal

**Files:**
- Create: `src/ui/flowchart.ts`; test `test/ui-flowchart.test.ts`
- Modify: `src/ui/markdown.ts` (`block`, case `'code'`), `src/ui/slash.ts` (`redrawTranscript`),
  `src/cli/interactive.tsx` (before `render(`), `src/ui/items.tsx` (the wraps key), `src/ui/turn.tsx` if the live
  reply needs a redraw when the load ends

**Interfaces, produced:**
- `loadFlowcharts(): Promise<void>`: imports Mermaid once; a failed load is swallowed and leaves charts as source.
  Load with `createMermaid()`, `await registerPlugins([{ ...flowchart, ascii }])`, then
  `await preload({ types: ['flowchart'], formats: ['ascii'] })`; without the preload `renderSync` throws `NOT_LOADED`.
- `flowchartsLoaded(): boolean`
- `drawFlowchart(source: string): { rows: string[]; columns: number } | undefined`: synchronous
  (`renderSync(source, { format: 'ascii' })`), made safe for the terminal after drawing, kept for the last 50 sources.
- `loadFlowchartsFor(texts: Iterable<string>): Promise<void>`: loads only when one of them holds a mermaid fence.

- [ ] Failing tests, then the code:
  - a closed flowchart draws `┌`, its labels and `▼`, in the code panel (`theme.panel2`, every row padded to the
    width), under a muted `flowchart` label
  - a drawing wider than the panel shows the source, its label row ending ` · too wide to draw here (104 columns)`
  - a drawing is never folded by `collapse`; a source shown in its place folds as code does
  - an open fence, `sequenceDiagram`, a syntax error, an empty chart and a chart before Mermaid has loaded show the
    source, byte for byte what the code block draws today
  - an open `mermaid` fence in a live reply starts the load, so the finished block is drawn when it is committed
  - an escape in a label, raw or as `&#27;`, never reaches the output
  - resuming: `redrawTranscript` and the start in `interactive.tsx` await `loadFlowchartsFor` the conversation's
    assistant messages before they replay
- [ ] `npm run check`, commit `feat(ui): …`

### Task 3: The web page and the desktop app

**Files:**
- Create: `web/src/flowchart/draw.ts` (the esbuild entry, → `/flowchart.js`), `web/src/flowchart/load.ts`;
  test `test/web-flowchart.test.ts`
- Modify: `web/src/markdown.tsx` (`code`), `web/src/views/CodeBlock.tsx`, `web/src/app.css`, `web/src/icons.ts`,
  `scripts/web-build.mjs`, `test/web-build.test.ts`

**Interfaces, produced:**
- draw.ts: `drawFlowchart(source: string, theme: 'light' | 'dark'): Promise<{ svg: string; width: number; height: number }>`,
  Mermaid's `base` theme with `themeVariables` from the page's palette (web/src/astryx.css): `mainBkg`, `nodeBorder`,
  `nodeTextColor`, `lineColor`, `textColor`, `titleColor`, `background`, `edgeLabelBackground`, `clusterBkg`,
  `clusterBorder`.
- load.ts: `FLOWCHART_MODULE = '/flowchart.js'` and `flowchartImage(source, theme)`, imported by path as
  `loadEmulator` does in web/src/views/Terminal.tsx; undefined when it can't be drawn; the last 50 kept.
- `CodeBlock` takes `chart?: string` (from `flowchartSource`).

- [ ] Failing tests, then the code:
  - the drawing is an `<img alt="Flowchart">` with a `data:image/svg+xml` source and the drawing's width and height,
    in a box that scrolls across; no SVG is ever put into the page itself
  - while it shows, the code stays in the page, hidden, so the block's textContent is still `codeBlockText`
  - a toggle, `Show source` / `Show drawing`, keyboard reachable; Copy copies the source either way
  - an open fence, a syntax error, an empty chart or a failed load shows the code with no toggle and no error
  - a change of theme draws it again; the source stays put until the new drawing is there
  - app.js holds no Mermaid code; flowchart.js stands alone with no imports; viewer.js is unchanged by it
- [ ] `npm run check`, commit `feat(web): …`

### Task 4: Docs, live trial, landing (lead)

- [ ] README.md and CHANGELOG.md lines, a reviewer on each diff, `npm run check` on the merged result, a look at real
  drawings in both themes and in a terminal, then land on `main`.
