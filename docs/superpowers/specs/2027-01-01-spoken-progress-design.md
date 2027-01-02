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
  before sentences are split, so "Rd." ends one only when a new sentence clearly follows, and no chunk grows past the
  limit.
- `src/voice/speakable.ts` stays for desktop notifications, which are read by eye: no expansion there.
- `speak()` in the terminal and `speakAnswer()` on the page take the answer's sources (`sourcesForItems`,
  `sourcesForAnswer`) and pass them on. The `say` fallback gets the same words,
  one chunk to a line, so that it pauses after a heading.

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
| `8 oz. cream cheese` | 8 ounces cream cheese |
| `Ohio St. beat Michigan`, `on Ohio St.` | Ohio State beat Michigan, on Ohio Street |
| `length * width`, `2**8` | length times width, 2 to the power of 8 |
| `e.g.`, `i.e.`, `etc.`, `vs.`, `approx.` | for example, that is, et cetera, versus, approximately |

- A state is expanded only in a street address; before a ZIP code that the state can have, after a place with a comma or
  of several words; or after "in", "near", "from", "to", "at", "around" or "outside" and a place ("in Providence, RI",
  and the places listed after it). Anything else stays as written: "Warning, CO is toxic", "Error AL 10234", but also
  "Weather for Tulsa, OK". Codes that are words or degrees (OK, IN, OR, ME, HI, ID, AR, CT, GA, MD, PA) must end their
  clause too, and DE and DC need an address or a ZIP code. No other number than a ZIP code is spelled out.
- "St." without a house number is a street only after a word like "on", or at a crossing. After a school's name it is
  "State"; otherwise it stays.
- House numbers are read as an address only when a street type follows within a few capitalised words.
- `[n]`: "from *site*" before the sentence's closing mark. The site is the part of the page's title that matches the name
  its host is registered under (`News | BBC` at news.bbc.co.uk is BBC), else the host as said ("ri dot gov"). Several
  sites join with "and". The same source in consecutive citations is said once.
- A citation that the sentence leans on is named in its place: "According to Yelp, it opens at 9", "Yelp says 9".
  Brackets that hold only citations go with them: "open (see [1])".
- `[1]`, `[1, 3]` or `[1-3]` after a word names the sources that are known, and nothing when none is. `[2024]` keeps its
  words without brackets; an index such as `a[1]` or `items[1]` is left alone.
- A list of sources that ends an answer is skipped: it is on screen.
- A star between two operands is "times", but not in a path or file name. Only HTML's own tags are taken out:
  `<Enter>` and `List<String>` keep their words.
- No bracket, asterisk, backtick or pipe is left for the voice to name, but for an index's brackets.

Tests: every row above; `[1, 3]` and `[1-2]`; a citation before and after the full stop; no sources; text with no
abbreviation unchanged; the same result from the terminal and the page; notifications not expanded.

## Task 2: spoken progress in Talk

New `web/src/voice/progress.ts`: the phrases, and a pure scheduler with the time passed in, like `talkStep`.

- **Acknowledge** as soon as the transcribed words are sent (never for an empty clip): "Let me see.", "One moment.",
  "Let me think."
- **Thinking**: nothing heard for 6 s and no tool running: "I'm thinking about the best option.", "Still working on
  it.", and so on. The wait doubles each time, up to 24 s. While a tool keeps running the same waits apply, with words
  that are true of any work: "Still working on it.", "This is taking a little longer."
- **Tool**: one phrase when a tool starts, by tool name: location "I'm trying to find that place.", web_search "I'm
  searching the web.", fetch_url "I'm reading a page.", weather "I'm checking the weather.", and likewise for the other
  tools quail has; any unknown tool gets a neutral phrase. Never the tool's arguments: they can be private or long.
- At least 4 s between the end of one phrase and the start of the next, and 1.5 s after an acknowledgement, so "Let me
  see." is soon followed by what the first tool does. The same tool isn't announced twice in a row, and a phrase isn't
  repeated back to back.
- A tool that starts while a phrase plays or during the gap is held. When the gap ends, the newest held tool that still
  runs is announced and the others are let go of: never a backlog. If none still runs, nothing is said. An approval,
  Escape and the answer let go of it too.
- Phrases are made with `voice.synthesize` and kept on the page. They are made one at a time and only while Talk listens,
  acknowledgements first, so they don't compete with the model. One that is due and not ready is made then, and
  played only if quail is still thinking. They are forgotten when the engine restarts, which is
  when a voice setting takes effect. A failure to make one is silent.
- The answer waits for the phrase being played and its own speech is made meanwhile. Every other way out of `thinking`
  (an approval, a turn with no answer, Talk off, leaving) cuts the phrase before the mic opens, so quail never hears itself.
- Escape during a phrase, or within 1.5 s after one, silences phrases for the rest of that turn. It doesn't stop the
  turn; the next Escape does, as usual. For a phone, the Talk strip is a button for as long, and does the same.
- A card that already waits when Talk comes on, or comes while the words are written down, pauses Talk at once: nothing
  is said over it, and Talk goes on when it is answered.
- A turn can be lost without its end being heard: the engine restarts, or the turn ends while the page is offline and
  comes back under another id. Once the page has caught up again, the engine has answered for the words sent, and nothing
  has run for 2 s, Talk listens again. A turn of a replay never counts as the one Talk waits for.
- Nothing is said while the page is offline or catching up, nor while a dictation records.
- A phrase that can't start within 4 s of being due isn't said, and an answer waits at most 8 s for a phrase to end.
- Settings ▸ Voice has a switch, on by default and kept on this device like Read answers aloud: "Say what quail is doing
  in Talk".

Tests: the scheduler (quick turn, long thought, long tool, ten tools, same tool twice, approval, Escape), a tool held
through a gap (still running, ended, several, and an approval, Escape or the answer meanwhile), the answer following a
phrase without cutting it, the mic never opening during a phrase, no phrase for an empty clip, the switch off, a card that
already waits, a lost turn, the page offline, a dictation, and Escape or a tap just after a phrase.

## Both

Implementers work in worktrees at the same time. Task 1 owns the text and the sources passed with an answer; Task 2 owns
when phrases play. Both touch `useTalk.ts` and `speaker.ts` lightly. The lead merges, writes the changelog and guide,
and runs `npm run check`.
