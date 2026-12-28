# Documents, a second opinion, and pictures for hosted models

## Documents and pictures: `read_file`

`read_file` opens more than text. What a file is goes by its content, not its name.

- **PDF, Word, Excel and PowerPoint** (`.pdf`, `.docx`, `.xlsx`, `.pptx`) come as their text: a PDF page by page, Word
  with its headings, lists and tables, Excel sheet by sheet with formulas as their last value, PowerPoint slide by slide
  with its notes. PDF needs macOS.
- **Pictures** go to a model that can see. A hosted model gets them only when you share them (below).
- **What it can't read** it says, and what to do: a password, a scan without text, an old `.doc`, `.xls` or `.ppt`, a
  damaged file, one over 50 MB.

## A second opinion: `ask_expert`

A model that is stuck can ask a stronger one. `ask_expert` sends your heavy model one question and up to 5 files, and
nothing else of the conversation. It is there when `models.heavy` is a hosted model with its key set and isn't the
model you're using:

```toml
[models]
heavy = "openrouter/anthropic/claude-opus-5.6"
```

- PDF, Word, Excel and PowerPoint files go as their text. Pictures aren't sent.
- **It asks first,** except in auto mode, where it runs at most 3 times a turn. The question names the model, and each
  file's line shows its size, how much text goes, and whether that is only the first part. If any of that changes before
  you answer, nothing is sent and the model has to ask again.
- A secret file, or one outside the project, asks in every mode.
- What it cost is part of the turn's cost, on the line under the answer.

This is apart from the advice quail asks for by itself when a turn keeps failing.

## Pictures that tools take

These stay on this Mac by default. To let a hosted model see them, turn on **Share tools’ pictures** in `/settings`,
which applies at once, or set it in your own config.toml and restart:

```toml
[share]
toolPictures = true
```

A project's settings can't turn it on. It covers the [browser tool's](browser.md) screenshots, mockups, 3D views and
picture files opened by `read_file`, for models on OpenRouter that take pictures.

**What never goes:** the `screen` tool's pictures, pictures from MCP servers, pages where you may be signed in, and any
picture taken while the setting was off.

**Picture files and 3D parts** go only when they are the project's own:

- Not a secret file, not one outside the project (also through a link), and not one with a second name elsewhere (a hard
  link). A picture in the project counts as the project's own however it got there, copies included.
- Once a command took a picture of the screen (`screencapture`), picture files and 3D views stay here for the rest of
  the conversation, and quail says so once. Mockups and web pages still go. quail doesn't notice other ways to capture
  the screen (`ffmpeg`, a script, inline code), a capture from an earlier conversation, or one that a summary has taken
  out of a reopened conversation.

quail keeps the last three pictures from tools. A fourth drops the earlier ones, and Claude's own reasoning from there
on is no longer sent back with them.

To show a hosted model a picture that stays here, attach it to your message.
