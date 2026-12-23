# Notes go to Apple's Notes app

**Status:** approved 2026-12-23.

**Why.** "Make a note" saves to quail's own store, which only quail can read. The author wants the note in the Notes
app (and so, presumably, on the phone), as reminders already are.

**Goal.** On the Mac, `notes` action=add makes a new note in the default folder of the Notes app, always.

**Not goals.** Reading, searching, editing or deleting anything in the Notes app; choosing a folder; moving notes
quail already holds; any change to `quail web` (Linux, no Notes app).

## Behaviour

- `add` takes the text and an optional short title. Without a title, Notes uses the first line, as it does by itself.
  Line breaks and lists are kept, and text is escaped, so `<b>` or `&` in a note reads as typed.
- `add` on the Mac asks for approval, as `reminders` does, showing the title and the text. Search stays free to run;
  delete still always asks.
- After Notes accepts it, quail keeps a copy in its own store, so search still finds it. Edits made in Notes don't
  reach the copy.
- `delete` removes quail's copy only, and its result says the note in the Notes app is still there.
- If Notes refuses or fails, nothing is stored and the result is an error. A blocked permission names System Settings →
  Privacy & Security → Automation.
- Off the Mac, `notes` behaves exactly as before.

## Constraints

- The tool stays one tool with a flat schema: a second notes tool would confuse a small model.
- The description and prompt text are fixed per platform, so the cached prefix stays byte-identical across turns.
- Note text reaches `osascript` as an argument, never spliced into the script.
- Tests never run the real `osascript`.

## Approaches

1. **Always the Notes app (chosen).** One meaning of "note", so the model can't pick the wrong place.
2. **Only when the app is named.** Keeps quick notes private, but the model must tell two destinations apart.
