# Tool images: MCP image results and `generate_image`

Approved by the author on 2026-12-18.

## Intent

The author wants to ask quail for a picture (a diagram, a mockup, an illustration) and get it back in the
conversation, in the terminal, in `quail web` and in the desktop app. They also want MCP servers that return images
to be useful rather than having their pictures dropped.

## Today

- A tool's `images` (screenshot, view3d) go to the model only. The transcript never gets them
  (`src/agent/toolrunner.ts`, where `answer.end` strips them).
- An MCP tool result's image content turns into `[image image/png omitted]` (`src/mcp/client.ts`, `callResult`).
- Nothing in quail calls an image-generation endpoint.

## Goals

1. **Images a tool shows the user.** A tool result can carry pictures for the user, apart from the pictures it sends
   the model. Like `map` and `sources`, the model never sees this field. The web and desktop apps draw each one as a
   thumbnail that opens the existing image viewer. The terminal prints the saved file's path as a link that opens it.
   A reopened conversation still shows them.
2. **MCP image results.** When an MCP tool returns image content, quail saves each image as a file under
   `<project>/.quail/images/`. The model sees the image if it can see images (and the `MAX_IMAGES` pruning applies). It
   always gets a line naming the saved file. The user is always shown the image.
3. **`generate_image` tool.** Arguments: `prompt` (required) and `image` (optional path to an input image, for edits).
   It calls OpenRouter's chat completions with `modalities: ['image', 'text']` and the model named by a new config key,
   `imageModel` (default `google/gemini-3.1-flash-image`, the current Flash image model on OpenRouter). It saves the result as a PNG under `.quail/images/` and
   returns the path, so the model can use the file in later steps. The user is always shown the image. It asks for
   approval before it runs, because it spends money. It is available in code and chat modes. If no key is set, it
   fails with a message naming `OPENROUTER_API_KEY`.

## Non-goals

- Local image generation (mflux). It was considered and set aside: memory is tight next to Ornith on 36 GB of GPU
  memory, and it would not work on Fly.
- Drawing images inside the terminal (iTerm or Kitty image protocols).
- Image generation through providers other than OpenRouter.

## Anti-goals

- Breaking the cache prefix. The new tool's schema is fixed text, so the tool list stays byte-identical across turns.
- A confusing schema for the local model: two flat string arguments, one obvious name.
- Base64 images held in saved sessions. A shown image is stored as a file path, and the clients read the file.

## Approaches

- **Generation backend:** OpenRouter (picked) against local mflux. OpenRouter uses the key quail already has and
  works the same on the Mac and on Fly. It costs a few cents an image and the prompt leaves the machine. mflux is free
  and private, but it is Mac only, slow (30–60 s) and needs 8–12 GB next to the chat model.
- **Showing MCP images:** keep them as tool-result images that reuse the existing screenshot path to the model, plus
  the new shown-images field (picked), against a separate MCP-only display. Reusing one field gives both features the
  same display.

## Left to the builder

- The exact name and shape of the shown-images field, and how the web client gets the bytes of a saved image. The
  file path is the stored form, and any read is fenced to the project's `.quail/images/` folder (security-sensitive
  code fails closed).
- File naming under `.quail/images/` (date and a short id are enough).
- The tool's description and prompt line, kept short for the local model.
