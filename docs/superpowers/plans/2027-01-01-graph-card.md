# Graph card: implementation plan

> Run through CLAUDE.md's workflow: an implementer per task, test first, a reviewer before it lands.

**Goal:** a `graph` tool in chat whose card draws functions in the terminal, quail web and Quail.app.

**Architecture:** `src/interaction/graphmath.ts` (pure, no imports that the page can't take) parses, samples and studies
formulas. A `graph` card kind carries formulas and ranges along the path every `ToolResult.card` already takes. The
terminal and the page each sample it for their own size.

**Spec:** docs/superpowers/specs/2027-01-01-graph-card-design.md

## Global constraints

- No new dependency. `graphmath.ts` and `card.ts` import no zod and no Node built-ins. Never `eval` or `new Function`.
- The system prompt and tool schemas are fixed text; the card never reaches a model request.
- Strings in a card are untrusted: the reader and the zod schema refuse what does not compile or is over a cap.
- User-facing text is sentence case and says what to do next. CHANGELOG.md, README.md and PLAN.md are the lead's.
- Never run `npm ci`, `npm install` or `npm run build:all`: node_modules is a link to the main checkout's.

## Review focus

1. Symmetric poles: `1/x` and `1/x^2` on -10..10 draw no line through the pole and no flattened graph. (Task 1)
2. What people type: `y = 2x`, `f(x) = (x+1)(x-1)`, `3sin(x)`, `2pi x`, `X^2`, `x²`, `−x`. (Task 1)
3. A formula with no value anywhere (`sqrt(-1-x^2)`, `ln(-x^2)`): an error that says so, not an empty card. (Task 2)
4. Hostile text: 10,000 nested parentheses or a 1 MB formula is refused fast, with no stack overflow. (Task 1)
5. Zooming far in or out keeps finite ranges, distinct tick labels and a responsive page. (Task 3)

## Tasks

- [x] **1. The maths.** Create `src/interaction/graphmath.ts`; test `test/graph-math.test.ts`.
  - `GRAPH_MAX_CURVES = 4`, `GRAPH_MAX_FORMULA = 200`, `GRAPH_MAX_X = 1e6`; `type Span = [number, number]`.
  - `compileFormula(text: string): { text: string; tex: string; at: (x: number) => number }`; throws a plain sentence.
    `text` has any `y =` or `f(x) =` taken off. The calculator's grammar, functions, constants and precedence
    (`-x^2` is `-(x^2)`, `^` is right-associative), plus `x`, `²`/`³` and multiplication by juxtaposition. `at` gives
    NaN where there is no real value, never throws. Parse once to a tree, with nesting capped. A test walks
    `CALC_FUNCTIONS` and `CALC_CONSTANTS` and compares values with `evaluate()`, so the two can't drift.
    An unknown variable: `A graph is drawn against x, and this formula uses "t". Write it with x.` An equation such as
    `x^2+y^2=1`: `Only formulas of the form y = f(x) can be graphed.`
  - `tex` reuses `src/interaction/calctex.ts` (extend it to take `x` and juxtaposition) rather than a second writer.
  - `sampleCurve(at, x: Span, count: number): { x: number; y: number }[][]`: unbroken runs. Break where a value is not
    finite, bisecting to the edge of the domain so `sqrt(x)` starts at 0, and where bisecting a step keeps its jump
    (`tan(x)`, `1/x`, `floor(x)`).
  - `fitY(runs, ): Span`: every value, or the middle 90% padded when the whole span is over 4 times it; 5% padding; a
    flat curve gets 1 either side.
  - `studyCurves(formulas, x: Span): { zeros: number[]; peaks: Point[]; lows: Point[] }[]` and
    `crossings(a, b, x): Point[]`: refined by bisection or golden section, at most 6 each, a jump is no zero, and a
    touch (`x^2` at 0) is one zero.
  - `niceTicks(span: Span, about: number): number[]` at steps of 1, 2 or 5 times a power of ten, and
    `tickLabel(value, step): string`.
- [x] **2. Card, tool and terminal.** Follow how `calc` and `clock` are wired.
  - `GraphCard { kind: 'graph'; formulas: string[]; x: Span; y: Span }` in `src/interaction/card.ts` with its reader,
    `buildGraphCard` and `ANSWER_KINDS`; zod in `src/engine/protocol/events.ts`; the protocol minor and
    docs/desktop/helper.md; `macos/QuailProtocol` `CardShapes.swift` and its test; frame fixtures.
  - `src/tools/graph.ts`, `graphTool`: `{ formulas: string, from?: number, to?: number }`, formulas separated by `;`.
    `risk: 'safe'`, traits and `brings` as `calculateTool`. In chat mode only, after `calculateTool`, with one prompt
    line. `toolVerb`, known tool names, fixtures and `npm run parity`.
  - The text for the model: a line a curve (range drawn, zeros, peaks, lows), a line a pair that crosses, and a last
    line that the user sees the graph, so don't draw or describe it point by point.
  - Terminal card in `src/ui/graphlines.ts`, drawn by `cardlines.ts`: braille with axes, tick labels and a legend, a
    colour a curve, and sentences in place of the drawing for a screen reader. Exact lines at widths 60 and 100.
- [x] **3. The page.** `web/src/graph.ts` (pure: view after a pan or zoom, paths, nearest point, words) and
  `web/src/views/GraphCardView.tsx`, drawn as SVG from `CardView.tsx`, also in Quail.app.
  - Grid, axes, ticks, legend by `MathView`. Curves are clipped to the plot and resampled for its width on each view.
  - Hover gives a crosshair with each curve's value. Drag pans; the wheel zooms about the pointer as in
    `web/src/mapgesture.ts`; buttons zoom in, out and back to the start; the keyboard can do all of it.
  - Colours from the page themes' chart tokens, legible in all 18 themes. Works at phone width and with touch.
- [ ] **4. Land (lead).** Review, full check, a live look on all surfaces, CHANGELOG, README, PLAN.
