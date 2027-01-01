# Themes for the page: design and plan

## Why

The page has one look, Fjord, in a light and a dark version. The author wants to choose the colours from common
themes, one for light and one for dark, without losing System's switch between the two.

## What the reader gets

Settings, Appearance has three selectors, each option of the last two with a swatch of its colours:

- **Theme**: System, Light or Dark, as before.
- **Light theme**: Fjord, GitHub Light, One Light, Ayu Light, Catppuccin Latte, Solarized Light, Gruvbox Light,
  Rosé Pine Dawn, Everforest Light.
- **Dark theme**: Fjord, GitHub Dark, Everforest Dark, One Dark, Catppuccin Mocha, Dracula, Nord, Tokyo Night,
  Gruvbox Dark.

The author named Fjord, GitHub, One Light, Ayu Light, Everforest and One Dark, and asked for five more common ones
each; the other five of each list are the builder's pick. Fjord stays the default.

A theme recolours everything drawn in tokens (code, statuses, modes and the pages' icons included), the terminal pane,
flowcharts, the 3D viewer, and in the Mac app the sidebar's glass and a new window's first colour. The choice is kept
in the browser or the app, and other open windows follow it.

**Not included:** the terminal UI (its palette is Covey, its setting `ui.background`), colours the reader edits, the
pixel art and the weather scenes, the charts' eight series colours and the labs' marks.

## Approaches

1. **One attribute for the palette drawn (chosen).** The script that runs before the first paint, and theme.ts after
   it, put `data-palette` on `<html>` for the scheme drawn; a generated stylesheet overrides the tokens under it.
   Fjord is no attribute, so astryx.css and its tests stay as they are.
2. Each token as `light-dark(var(--light-x), var(--dark-x))`. No script is needed when the device's scheme changes, but
   every token and every test that reads one changes.
3. An accent colour only. Less work, but a theme would not look like itself.

## Decisions

- Palettes are data in `src/art/pagethemes.ts`, in the themes' published colours. Text that misses its contrast is
  moved toward the ink by a function until it passes (4.5:1 for words, 3:1 for icons), so no value is tuned by hand.
- `web/src/palettes.css` is generated from that file and checked in; a test fails when the two differ.
- An override is written `light-dark(theirs, Fjord's)` (or the other way round), so a part of the page that forces the
  other scheme still gets a whole palette.
- Storage keys: `quail.theme` (unchanged), `quail.theme.light`, `quail.theme.dark`. An unknown name is Fjord.
- `theme.json` in the app gains `light` and `dark`. Values come from a renderer, so an unknown one is ignored.

## Plan

Each step starts with its failing test.

1. Palettes, the contrast function and the generated stylesheet. Tests: every theme's text, icon, mode, page and
   syntax colours at their contrast; the file matches the generator; Fjord's own values are unchanged.
2. theme.ts, theme.js, Settings' two selectors. Tests: the script and the module agree for every theme and stored
   value, a stored unknown name, blocked storage, a choice made in another window, the device changing scheme.
3. What a canvas draws (terminal, flowcharts, viewer) and the Mac app (window colour, glass). Tests: each follows the
   palette; a flowchart drawn in one theme is not reused in another; a bad value from a page changes nothing.
4. Look at every theme in a browser, review, document, land.
