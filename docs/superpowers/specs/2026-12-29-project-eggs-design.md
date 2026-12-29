# Eggs you choose for your projects

The owner asked for "custom egg selection or generation (with colors and patterns selector) for projects" (2026-12-29)
and approved the design below, with a fixed set of colours. Choices marked *(lead)* were not discussed.

**What it is for:** telling projects apart at a glance, and fun.

## Approaches

- **A fixed set of colours (picked):** every combination is checked to show on the card in both themes.
- **Any colour:** a full picker. Freer, but some eggs would fade into the card, and the shading has to be guessed.

## What the owner sees

- **Customize egg…** in a project card's ⋯ menu (and its right-click), and the egg itself is a button. Both open a dialog
  titled "Egg for <project>".
- The dialog has a large preview, ten shell colours, six marking colours and five patterns: Speckles, Blotches, Bands,
  Zigzag and Plain. Patterns are shown as tiny eggs in the colours chosen. The preview follows each choice.
- **Surprise me** picks a random shell, marking colour, pattern and arrangement. Pressed again, it always gives another egg.
- **Use automatic egg** goes back to the egg quail draws from the folder's path. Like every choice, it counts on **Save**.
  **Cancel**, Escape and the close button leave the egg as it was.
- *(lead)* The dialog opens on the egg the project has. For an automatic one it marks the nearest choices, and shows
  the egg unchanged until something is chosen.
- *(lead)* Plain has no markings, so the marking colours are disabled while it is chosen.
- *(lead)* A save that is refused says why in the dialog, which stays open with the choices.

## Rules

- A project nobody customized keeps the very egg it has today.
- An egg is saved as `{ shell, marks, pattern, seed }`: three names from the sets and a whole number for the arrangement.
  One that can't be read is the automatic egg, never an error.
- The app keeps it in its recent list, beside the pin; quail web in the engine's database. Forget and Remove drop it.
  *(lead)* So does falling off the app's list, which keeps 20 folders besides the pinned ones.
- The Mac app and quail web keep separate lists of projects, so an egg chosen in one is not in the other.
- The egg's button is named for its project; a colour is never told by colour alone: each choice has a name.

## Not in it

Any colour, drawing by hand, importing pictures, eggs elsewhere than the Projects page, and the terminal, which shows no
project eggs. Quail's own eggs (the busy line, the nest, the header) stay as they are.
