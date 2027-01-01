# Graphs of functions: design

Approved by the author on 2027-01-01, in chat.

**Want.** "graph sin(x) and x^2/4 from -5 to 5" in a chat draws the curves as a card in the answer, in the terminal,
quail web and Quail.app. quail works the points out itself, so the model never invents them.

**What it does**

- One tool, `graph`, in chat mode only: another tool costs a local model attention, so ask, code and work go without.
- Up to four `y = f(x)` curves on shared axes, with a grid and a legend in typeset maths. x runs from -10 to 10
  unless the message says otherwise. The y range is chosen so a spike, like the one in `1/x`, doesn't flatten the rest.
- The line breaks where a function has no value (`sqrt(x)` below 0) or jumps (`tan(x)`).
- On the page: hover to read values, drag to pan, scroll to zoom. In the terminal: a still picture in braille dots.
- The model gets text: approximate zeros, peaks, lows and crossings.

**Not now:** 3D surfaces, implicit curves (circles), sliders, data from files.

**Approaches**

1. *The card carries the formulas and the two ranges; each surface computes the points (chosen).* Panning and zooming
   need values outside the first view, so the page must evaluate anyway. The payload is under 1 KB, and a saved
   conversation stays small. It needs an evaluator with no zod or Node built-ins, since the page imports it.
2. *The card carries sampled points, as the price card does.* Simpler for the page, but a pan would run off the data.
3. *The model writes SVG or code.* No new tool, but a local model gets points wrong, which is what this is to prevent.

**Calls made by the builder:** it is a ninth kind of the existing display card (`ToolResult.card`), not a payload of its
own. The evaluator computes with doubles, not the calculator's exact fractions: a graph needs thousands of values, and
a pixel is no finer. It also reads `2x` and `(x+1)(x-1)`, which people write and the calculator refuses. Scroll-to-zoom
follows what the map card does, so that reading past a graph doesn't get caught in it.
