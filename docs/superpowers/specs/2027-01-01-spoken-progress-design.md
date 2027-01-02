# Spoken progress and cleaner speech: design and plan

Owner request, 2027-01-01; design approved the same day.

**Why.** Talk is silent until the whole turn ends, so a search feels like nothing is happening. And the voice reads
what was written for the eye: "240 Road Name Rd, RI 01234 [1]" is heard as "Rd", "R I" and "left bracket one".

**Goals.** Something is heard soon after the owner stops talking, and now and then while quail works. An answer is heard
as a person would say it. What is on screen doesn't change.

**Not now.** Speaking the answer while it is still being written. Progress phrases outside Talk.

**Approaches.** Phrases: a fixed list, made ahead (picked: plays at once, costs the model nothing), or written by the
model (more specific, but slower, and it spends the local model's time). Cleanup: rules (picked: instant, testable), or
a model pass (slower, can change facts).

## Task 1: one shared speech cleanup

New `src/interaction/spokentext.ts`, pure and free of Node imports, because the page bundles it too. It replaces the
Markdown and chunking rules in `src/voice/tts.ts` and `web/src/voice/speech.ts`.

- `spokenLines(markdown: string, sources?: readonly Source[]): string[]`: plain lines as they should be heard.
- `speechChunks(markdown: string, o?: { max?: number; sources?: readonly Source[] }): string[]`: today's chunk rules
  (200 characters, first clause split, about 2000 characters read, then "The rest is on screen."). Words are expanded
  before sentences are split, so "Rd." never ends one and no chunk grows past the limit.
- `src/voice/speakable.ts` stays for desktop notifications, which are read by eye: no expansion there.
- `speak()` in the terminal and `speakAnswer()` on the page take the answer's sources (`sourcesForItems`,
  `sourcesForAnswer`) and pass them on. The `say` fallback gets the same words.

What is heard:

| Written | Heard |
|---|---|
| `240 Road Name Rd, RI 01234 [1]` | two forty Road Name Road, Rhode Island, zero one two three four, from *site* |
| `12 Oak St`, `St. Louis` | twelve Oak Street, Saint Louis |
| `5 Elm Dr`, `Dr. Lee` | five Elm Drive, Doctor Lee |
| `1005 Main St`, `1200 Main St` | ten oh five Main Street, twelve hundred Main Street |
| `02903-1234` after a state | zero two nine zero three, one two three four |
| `240 people`, `in 2024` | unchanged |
| `5 km`, `60 mph`, `72°F` | 5 kilometers, 60 miles per hour, 72 degrees Fahrenheit |
| `e.g.`, `i.e.`, `etc.`, `vs.`, `approx.` | for example, that is, et cetera, versus, approximately |

- A state is expanded only before a ZIP code, or after a comma that follows a capitalised place name. "OK", "IN", "OR",
  "ME" and "HI" as ordinary words are left alone. A ZIP code is five digits after a state; no other number is spelled out.
- House numbers are read as an address only when a street type follows within a few capitalised words.
- `[n]`: "from *site*" before the sentence's closing mark, using `findCitations`. The site is the part of the page's
  title that matches its host (`Menu | Yelp` at yelp.com is Yelp), else the host as said ("ri dot gov"). Several sites
  join with "and". The same source in consecutive citations is said once. A marker with no known source is dropped when
  it is a lone small number after a word; `[2024]` keeps its words without brackets; code such as `a[1]` is left alone.
- No bracket, asterisk, backtick or pipe is left for the voice to name.

Tests: every row above; `[1, 3]` and `[1-2]`; a citation before and after the full stop; no sources; text with no
abbreviation unchanged; the same result from the terminal and the page; notifications not expanded.

## Task 2: spoken progress in Talk

New `web/src/voice/progress.ts`: the phrases, and a pure scheduler with the time passed in, like `talkStep`.

- **Acknowledge** as soon as the transcribed words are sent (never for an empty clip): "Let me see.", "One moment.",
  "Let me think."
- **Thinking**: nothing heard for 6 s and no tool running: "I'm thinking about the best option.", "Still working on
  it.", and so on. The wait doubles each time, up to 24 s.
- **Tool**: one phrase when a tool starts, by tool name: location "I'm trying to find that place.", web_search "I'm
  searching the web.", fetch_url "I'm reading a page.", weather "I'm checking the weather.", and likewise for the other
  tools quail has; any unknown tool gets a neutral phrase. Never the tool's arguments: they can be private or long.
- At least 4 s between the end of one phrase and the start of the next. The same tool isn't announced twice in a row, and
  a phrase isn't repeated back to back. A phrase that comes due during a gap is dropped, not queued.
- Phrases are made with `voice.synthesize` and kept on the page. They are made one at a time and only while Talk listens,
  acknowledgements first, so they don't compete with the model. One that is due and not ready is made then, and
  played only if quail is still thinking. Changing a voice setting forgets them. A failure to make one is silent.
- The answer waits for the phrase being played and its own speech is made meanwhile. Every other way out of `thinking`
  (an approval, a turn with no answer, Talk off, leaving) cuts the phrase before the mic opens, so quail never hears itself.
- Escape during a phrase silences phrases for the rest of that turn. It doesn't stop the turn.
- Settings ▸ Voice has a switch, on by default and kept on this device like Read answers aloud: "Say what quail is doing
  in Talk".

Tests: the scheduler (quick turn, long thought, ten tools, same tool twice, approval, Escape), the answer following a
phrase without cutting it, the mic never opening during a phrase, no phrase for an empty clip, the switch off.

## Both

Implementers work in worktrees at the same time. Task 1 owns the text and the sources passed with an answer; Task 2 owns
when phrases play. Both touch `useTalk.ts` and `speaker.ts` lightly. The lead merges, writes the changelog and guide,
and runs `npm run check`.
