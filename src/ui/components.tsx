import { isAbsolute, relative } from 'node:path';
import chalk from 'chalk';
import { Box, Text } from 'ink';
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { EGG_TICK_MS, TWINKLE } from '../art/motion';
import { takeBackHint } from '../autonomy/glance';
import { callLabel } from '../interaction/calllabel';
import { type CardDisplay, cardPlacement } from '../interaction/card';
import { readFinanceDisplay } from '../interaction/finance';
import { readShownImages } from '../interaction/images';
import { climbText, mapsLinkText, mapsTarget, readMapDisplay } from '../interaction/map';
import { cacheTone, formatRequestRows, summarizeTurn, type TurnStats, turnLineParts } from '../interaction/turnstats';
import { readWeatherDisplay } from '../interaction/weather';
import { fileLink, linksEnabled, webLink } from '../links';
import { colourLevel } from '../nocolor';
import { folded } from '../store/match';
import { ASK_USER } from '../tools/ask';
import { imperial } from '../tools/location/units';
import { type Risk, type ToolResult, traitsByName } from '../tools/registry';
import { duration, tildify } from '../util/format';
import { displayText, nameInOneLine } from '../util/text';
import { type CardTone, cardLines, terminalCard } from './cardlines';
import { type FinanceTone, financeCard } from './financelines';
import { colorAt, flow, shimmer } from './gradient';
import { truncateEnd } from './graphemes';
import {
  eachKey,
  pastedLine,
  useAnswerKeys,
  useHeldSinceBefore,
  useKeyInput,
  useKeyState,
  useShownFor,
} from './keyinput';
import { detab } from './markdown';
import { bannerRows } from './quail';
import type { ReadingLine } from './readingline';
import { look, riskColor, screenReader, spinner, theme, toolVerb } from './theme';
import { canAnswerApproval } from './typeahead';
import { listFit, PANEL_EDGE, textRows } from './viewport';
import { iconRuns, type WeatherLine, weatherCard } from './weatherlines';

export { duration, tildify };

export function useTicker(ms = 80, active = true) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms, active]);
  return n;
}

// ── banner ──────────────────────────────────────────────────────────────────

/**
 * The card width at which everything fits: the quail, the wordmark, the full code-mode tip and, past a clear gap, the
 * egg. The card itself stretches across the window; narrower than this, the egg is left out or the tip cut short.
 */
export const BANNER_FULL = 90;

/**
 * The header: a floating gradient card with the quail, the wordmark and a spinning egg (see quail.ts and egg.ts).
 * `animate` turns the egg; inline mode leaves it off because the banner is printed once into Ink's <Static>.
 */
export function Banner({
  mode,
  version,
  width,
  animate = false,
  ...words
}: {
  mode: string;
  model: string;
  cwd: string;
  version: string;
  tip?: string;
  width: number;
  animate?: boolean;
}) {
  const modeLabel = bannerMode(mode);
  const model = displayText(words.model);
  const cwd = displayText(tildify(words.cwd));
  const tip = words.tip && displayText(words.tip);
  const plain = screenReader();
  // Without colour the egg isn't drawn, so there is nothing to animate.
  const frame = useTicker(EGG_TICK_MS, animate && colourLevel() > 0 && !plain);
  // Two columns of margin each side so the card floats clear of the edges.
  const rows = useMemo(
    () =>
      bannerRows({
        mode: modeLabel,
        model,
        cwd,
        version,
        tip,
        width: width - 4,
        frame,
      }),
    [modeLabel, model, cwd, version, tip, width, frame],
  );
  if (plain)
    return (
      <Box flexDirection="column" marginTop={1} marginBottom={1}>
        <Text>{`quail v${version} · ${modeLabel} · ${model}`}</Text>
        <Text>{cwd}</Text>
        {tip ? <Text>{tip}</Text> : null}
      </Box>
    );
  return (
    <Box flexDirection="column" marginLeft={2} marginTop={1} marginBottom={1}>
      {rows.map((row, i) => (
        <Text key={i} wrap="truncate-end">
          {row}
        </Text>
      ))}
    </Box>
  );
}

/** The mode as the banner names it. */
const bannerMode = (mode: string) => ({ ask: 'ask', chat: 'assistant', code: 'code', work: 'work' })[mode] ?? mode;

// ── transcript items ────────────────────────────────────────────────────────

/** A filled panel with an accent bar down its left edge (opencode style) in place of a ruled box. */
export function Panel({
  bar,
  bg = theme.panel,
  children,
  paddingY = 0,
  marginBottom = 0,
  marginTop = 0,
}: {
  bar?: string;
  bg?: string;
  children: ReactNode;
  paddingY?: number;
  marginBottom?: number;
  marginTop?: number;
}) {
  return (
    <Box
      flexDirection="column"
      backgroundColor={bg}
      paddingX={1}
      paddingY={paddingY}
      marginBottom={marginBottom}
      marginTop={marginTop}
      borderStyle={bar ? 'bold' : undefined}
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeft={!!bar}
      borderLeftColor={bar}
    >
      {children}
    </Box>
  );
}

/**
 * The margins that line the transcript and the typing box up with the header's text: the header pads its line by two
 * columns, and a box's left bar plus its padding takes one more, so one column on the left and two on the right.
 */
export const INSET = { left: 1, right: 2 } as const;

/** The columns before an answer's rows: its ◆, or the blank that lines later blocks up with it. */
const ANSWER_MARK = { first: '◆ ', later: '  ' } as const;

/**
 * The columns an answer's rows may take in a terminal `columns` wide, for renderMarkdown: what INSET and the mark
 * leave. One more, and Ink measures the full rows as two each and draws them as one, with the rest left blank, or puts
 * a table's right border on a row of its own. So the floor is only for a terminal too narrow to read an answer in.
 */
export const answerWidth = (columns: number) =>
  Math.max(20, columns - INSET.left - INSET.right - ANSWER_MARK.first.length);

/**
 * Lays its children out inside INSET, so transcript items and the typing box share the header's edges. `hidden` ones
 * take no rows and keep their state.
 */
export function Inset({ children, hidden = false }: { children: ReactNode; hidden?: boolean }) {
  return (
    <Box
      flexDirection="column"
      marginLeft={INSET.left}
      marginRight={INSET.right}
      flexShrink={0}
      display={hidden ? 'none' : 'flex'}
    >
      {children}
    </Box>
  );
}

export function UserMessage({ text }: { text: string }) {
  return (
    <Panel bar={theme.accent2} paddingY={1} marginTop={1} marginBottom={1}>
      <Text color={theme.user}>{detab(text)}</Text>
    </Panel>
  );
}

/**
 * `gap`: a blank line above, to part the answer from the compact tool rows (no margin of their own) just before it.
 * The mark must not shrink: beside rows too wide for a narrow terminal it would give up part of a column, and the rows
 * are then measured at one width and drawn at another (see answerWidth).
 */
export function AssistantBlock({ rendered, first, gap }: { rendered: string; first: boolean; gap?: boolean }) {
  return (
    <Box flexDirection="row" marginTop={gap ? 1 : 0} marginBottom={1}>
      <Box flexShrink={0}>
        <Text color={theme.accent}>{first ? ANSWER_MARK.first : ANSWER_MARK.later}</Text>
      </Box>
      <Box flexShrink={1} flexDirection="column">
        <Text>{rendered}</Text>
      </Box>
    </Box>
  );
}

/**
 * A finished thought. `compact` (code mode, ctrl+o off) draws nothing: the turn's stats line says how long the model
 * took, and a "Thought for 3.2s" row before every step is most of what made a code turn long.
 */
export function ThoughtLine({
  seconds,
  text,
  expanded,
  compact,
}: {
  seconds: number;
  text?: string;
  expanded?: boolean;
  compact?: boolean;
}) {
  if (compact) return null;
  const body = text?.trim();
  return (
    <Box marginBottom={1} flexDirection="column">
      <Text>
        <Text color={theme.think} italic>
          {'✻ '}Thought for {seconds < 1 ? '<1' : seconds.toFixed(1)}s
        </Text>
        {body && !expanded ? <Text color={theme.faint}> · ctrl+o to expand</Text> : null}
      </Text>
      {body && expanded ? (
        <Panel bg={theme.panel2}>
          <Text color={theme.muted} italic>
            {detab(body)}
          </Text>
        </Panel>
      ) : null}
    </Box>
  );
}

/**
 * What quail is doing right now: a spinner and label in a flowing gradient, then the turn's details. With `progress`,
 * how far it has come stands between them, as a bar and a count or as the count alone.
 */
export function BusyLine(line: {
  frame: number;
  label: string;
  detail: string;
  progress?: Pick<ReadingLine, 'bar' | 'count'>;
}) {
  const { frame, label, detail, progress } = line;
  const after = progress?.bar || !screenReader() ? ' ' : ', ';
  return (
    <Box marginBottom={1}>
      <Text wrap="truncate-end">
        {flow(spinner(frame), frame)} <Text bold>{flow(progress ? label : `${label}…`, frame)}</Text>
        {progress ? (
          <Text color={theme.muted}>
            {after}
            {progress.bar ? (
              <>
                {progress.bar.read}
                <Text color={theme.faint}>{progress.bar.left}</Text>{' '}
              </>
            ) : null}
            {progress.count}
          </Text>
        ) : null}
        <Text color={theme.faint}> ({detail})</Text>
      </Text>
    </Box>
  );
}

/** Live thinking: a twinkling star, a shimmering label and the last few lines of the thought. */
export function ThinkingLive({ frame, tail }: { frame: number; tail: string }) {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text italic>
        {screenReader() ? (
          'Thinking…'
        ) : (
          <>
            <Text color={theme.accent2}>{TWINKLE[frame % TWINKLE.length]} </Text>
            {shimmer('Thinking…', frame, theme.think, theme.cream)}
          </>
        )}
      </Text>
      <Box paddingLeft={2}>
        <Text color={theme.faint} italic>
          {tail}
        </Text>
      </Box>
    </Box>
  );
}

/** A tool whose label starts with the file it touches (ToolTraits.labelPath): make that path clickable. */
export function linkLabel(tool: string, label: string): string {
  if (!traitsByName(tool).labelPath) return label;
  const m = /^(\S+)(.*)$/s.exec(label);
  return m ? fileLink(m[1], m[1]) + m[2] : label;
}

/** How a call ended, for its mark and colours. A failure wins over a warning, should a result ever say both. */
type ToolOutcome = 'done' | 'warning' | 'error';
const toolOutcome = (result?: ToolResult): ToolOutcome =>
  result?.isError ? 'error' : result?.warning ? 'warning' : 'done';
const outcomeMark: Record<ToolOutcome, string> = { done: '●', warning: '▲', error: '✗' };
/**
 * The colour of a call that did not simply succeed, for its mark and summary; undefined for a clean one, which keeps
 * its own. Read when drawn, because a light terminal changes the theme after this module loads.
 */
const outcomeColor = (outcome: ToolOutcome): string | undefined =>
  outcome === 'error' ? theme.err : outcome === 'warning' ? theme.warn : undefined;

/**
 * What to type to take back what the call did in the owner's name, or to stop it. Read once for each row: a hint that is
 * out of date by then is answered with what became of it.
 */
function TakeBackHint({ effect, effectKey }: Pick<ToolResult, 'effect' | 'effectKey'>) {
  const hint = useMemo(() => takeBackHint(effect, effectKey), [effect, effectKey]);
  return hint ? <Text color={theme.faint}> · {hint}</Text> : null;
}

export function ToolLine({
  name,
  label,
  risk,
  result,
  ms,
  running,
  frame = 0,
  since,
  detail,
  expanded,
  compact,
  width = 80,
}: {
  name: string;
  label: string;
  risk: Risk;
  result?: ToolResult;
  ms?: number;
  running?: boolean;
  frame?: number;
  /** When a running tool started: its elapsed time shows after a couple of seconds. */
  since?: number;
  /** Live progress from a running tool (a command's latest output line, a subagent's step). */
  detail?: string;
  /** Show a tool's whole display (a diff, a file) instead of its first lines. */
  expanded?: boolean;
  /** A call that went fine is one row with its summary, no display and no blank line after it (see compactRow). */
  compact?: boolean;
  /** The columns the row may take, for a weather or finance card; 80 when not given. */
  width?: number;
}) {
  const outcome = toolOutcome(result);
  const color = outcomeColor(outcome) ?? riskColor[risk];
  // A failed call, or one that left a failed check, is marked by shape as well as colour, for colour-blind eyes and
  // monochrome terminals.
  const dot = running ? flow(spinner(frame), frame) : outcomeMark[outcome];
  const verb = toolVerb[name] ?? displayText(name);
  const shownLabel = detab(callLabel(name, label));
  const secs = running && since ? Math.floor((Date.now() - since) / 1000) : 0;
  const oneRow = compactRow({ compact, running, result, outcome });
  const card = result && terminalCard(result, name, expanded ?? false);
  // A card from the work itself stands where its raw text would.
  const replaced = card && cardPlacement(card, name) === 'detail';
  if (result && answeredQuestion({ name, running, result, outcome }))
    return (
      <Box marginBottom={compact ? 0 : 1}>
        {/* Apart from the words, so the rows a long question wraps onto sit under the verb. */}
        <Box flexShrink={0}>
          <Text color={color}>{dot} </Text>
        </Box>
        <Text>
          <Text bold color={theme.cream}>
            {verb}
          </Text>
          <Text color={theme.muted}> {shownLabel}</Text>
          <Text color={theme.faint}> → </Text>
          <Text color={theme.text}>{compactSummary(result)}</Text>
        </Text>
      </Box>
    );
  return (
    <Box flexDirection="column" marginBottom={running || oneRow ? 0 : 1}>
      <Box>
        {/* The dot and verb must not shrink: a long label would otherwise squeeze the dot's space onto a new line. */}
        <Box flexShrink={0}>
          <Text color={color}>{dot} </Text>
          <Text bold color={theme.cream}>
            {running ? shimmer(verb, frame, theme.cream, color) : verb}
          </Text>
        </Box>
        {label ? (
          <Box flexShrink={1} marginLeft={1}>
            <Text color={theme.muted} wrap="truncate-middle">
              {linkLabel(name, shownLabel.replace(/\n/g, ' ⏎ '))}
            </Text>
          </Box>
        ) : null}
        {secs >= 2 ? (
          <Box flexShrink={0} marginLeft={1}>
            <Text color={theme.faint}>{secs}s</Text>
          </Box>
        ) : null}
        {oneRow && result ? (
          <Box flexShrink={0} marginLeft={1}>
            <Text color={theme.faint}>
              · <Text color={theme.muted}>{compactSummary(result)}</Text>
              {ms && ms > 500 ? ` · ${(ms / 1000).toFixed(1)}s` : ''}
              <TakeBackHint effect={result.effect} effectKey={result.effectKey} />
            </Text>
          </Box>
        ) : null}
      </Box>
      {running && detail ? (
        <Box paddingLeft={2}>
          <Text color={theme.faint} wrap="truncate-end">
            ⎿ {detab(detail).replace(/\s+/g, ' ')}
          </Text>
        </Box>
      ) : null}
      {result && !oneRow ? (
        <Box paddingLeft={2} flexDirection="column">
          <Text>
            <Text color={theme.faint}>⎿ </Text>
            <Text color={outcomeColor(outcome) ?? theme.muted}>
              {detab(result.summary ?? (result.isError ? firstLine(result.output) : 'done'))}
            </Text>
            {ms && ms > 500 ? <Text color={theme.faint}> · {(ms / 1000).toFixed(1)}s</Text> : null}
            <TakeBackHint effect={result.effect} effectKey={result.effectKey} />
          </Text>
          <MapsLink result={result} />
          <ImagesLink result={result} />
          <WeatherCard result={result} width={width - 2} />
          <FinanceCard result={result} width={width - 2} />
          {card ? <ToolCard card={card} width={width - 2} /> : null}
          {result.display && !replaced ? <ToolDisplay text={result.display} expanded={expanded} /> : null}
        </Box>
      ) : null}
      {result && oneRow ? (
        <Box paddingLeft={2} flexDirection="column">
          <MapsLink result={result} />
          <ImagesLink result={result} />
          <WeatherCard result={result} width={width - 2} />
          <FinanceCard result={result} width={width - 2} />
          {card ? <ToolCard card={card} width={width - 2} /> : null}
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * Whether a finished call is drawn as one row: compact, done and without trouble. A failed call or one that left a
 * failed check keeps its summary line and display, since what went wrong is what the owner reads.
 */
export function compactRow(o: {
  compact?: boolean;
  running?: boolean;
  result?: ToolResult;
  outcome: ToolOutcome;
}): boolean {
  return Boolean(o.compact && !o.running && o.result && o.outcome === 'done');
}

/**
 * Whether a call is a question (ask_user) that was put to the user, drawn as `Ask <question> → <answer>` and wrapped,
 * never cut. Every other row cuts a long label in the middle and keeps its summary whole, which is right for a path
 * or a command but left a question as "Which ba…app use?", or dropped it beside a long answer, and the question with
 * its answer is what this row is kept for. How long the user took to answer is left out: it says nothing about the
 * call. A question from before the conversation was reopened is drawn the same way, its answer read back from the
 * saved result (replayedResults). A refused question is drawn as any failed call, and a reopened one that holds no
 * answer as any earlier call (its result has no output).
 */
export function answeredQuestion(o: {
  name: string;
  running?: boolean;
  result?: ToolResult;
  outcome: ToolOutcome;
}): boolean {
  return o.name === ASK_USER && !o.running && o.outcome === 'done' && Boolean(o.result?.output);
}

/** A compact row's result: the call's summary on one line (`done` when it has none). */
export function compactSummary(result: ToolResult): string {
  return detab((result.summary ?? 'done').split('\n')[0]);
}

/**
 * The line under a place or route result that opens it in Apple Maps: a terminal cannot draw the map the page does.
 * A bike or foot route has its climb on a line below; its steps stay in the text the model read.
 * The link follows `ui.links` as file links do (see webLink). The map is read again here, so a result replayed from a
 * saved conversation is checked like a live one, and a failed call has no line.
 */
function MapsLink({ result }: { result: ToolResult }) {
  const map = result.isError ? undefined : readMapDisplay(result.map);
  if (!map) return null;
  const climb = climbText(map, imperial());
  return (
    <Box paddingLeft={2} flexDirection="column">
      <Text color={theme.faint}>{webLink(mapsTarget(map).url, mapsLinkText(map))}</Text>
      {climb ? <Text color={theme.faint}>{climb}</Text> : null}
    </Box>
  );
}

/** A path as the terminal shows it: from the folder quail runs in when it is inside it, else as it is. */
function displayPath(path: string): string {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path;
}

/**
 * One line for each picture a tool made, `image: <path>`, a link to the file when links are on: a terminal cannot
 * draw it. The path reads from the folder quail runs in when it is inside it. The list is read again here, so a result
 * replayed from a saved conversation is checked like a live one, and a failed call has no lines.
 */
function ImagesLink({ result }: { result: ToolResult }) {
  const images = result.isError ? undefined : readShownImages(result.shownImages);
  if (!images) return null;
  return (
    <>
      {images.map((image) => (
        <Box key={image.path} paddingLeft={2}>
          <Text color={theme.faint}>image: {fileLink(image.path, displayText(displayPath(image.path)))}</Text>
        </Box>
      ))}
    </>
  );
}

function WeatherLineText({ line }: { line: WeatherLine }) {
  return (
    <Text>
      {line.map((seg, i) => (
        <Text key={i} color={theme[seg.tone]}>
          {seg.text}
        </Text>
      ))}
    </Text>
  );
}

/**
 * The weather card under a weather result: the icon in half blocks beside the weather now, a row a day for a longer
 * forecast or a tile an hour for part of a day and, for a reopened one, when it was fetched (see weatherCard). The
 * forecast is read again here, so a result replayed from a saved conversation is checked like a live one, and a failed
 * call has no card. A screen reader gets the lines without the icon, and a terminal without colour the lines without
 * it too.
 */
function WeatherCard({ result, width }: { result: ToolResult; width: number }) {
  const weather = result.isError ? undefined : readWeatherDisplay(result.weather);
  if (!weather) return null;
  const plain = screenReader();
  const card = weatherCard(weather, { width, now: Date.now(), plain, art: colourLevel() > 0, light: look.light });
  const rows = [...card.days, ...card.hours];
  return (
    <Box flexDirection="column">
      <Box alignItems="center">
        {card.icon ? (
          <Box flexDirection="column" flexShrink={0} marginRight={3}>
            {card.icon.map((line, i) => (
              <Text key={i}>
                {iconRuns(line).map((run, j) => (
                  <Text key={j} color={run.fg} backgroundColor={run.bg}>
                    {run.text}
                  </Text>
                ))}
              </Text>
            ))}
          </Box>
        ) : null}
        <Box flexDirection="column">
          {card.facts.map((line, i) => (
            <WeatherLineText key={i} line={line} />
          ))}
        </Box>
      </Box>
      {rows.length ? (
        <Box flexDirection="column" marginTop={1}>
          {rows.map((line, i) => (
            <WeatherLineText key={i} line={line} />
          ))}
        </Box>
      ) : null}
      {card.stale ? <Text color={theme.faint}>{card.stale}</Text> : null}
    </Box>
  );
}

/** The theme colour of each finance tone. A rise and a fall take the ones for done and failed, and always an arrow. */
const FINANCE_COLOR: Record<FinanceTone, keyof typeof theme> = {
  text: 'text',
  muted: 'muted',
  faint: 'faint',
  up: 'ok',
  down: 'err',
};

/**
 * The finance card under a quote or company result (see financeCard). The numbers are read again here, so a result
 * replayed from a saved conversation is checked like a live one, and a failed call has no card. A screen reader gets
 * sentences instead of the drawing.
 */
function FinanceCard({ result, width }: { result: ToolResult; width: number }) {
  const finance = result.isError ? undefined : readFinanceDisplay(result.finance);
  if (!finance) return null;
  const card = financeCard(finance, { width, now: Date.now(), plain: screenReader(), light: look.light });
  return (
    <Box flexDirection="column">
      {card.map((line, i) => (
        <Text key={i}>
          {line.map((seg, j) => (
            <Text key={j} color={theme[FINANCE_COLOR[seg.tone]]}>
              {seg.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}

/** The theme colour of each tool card tone. */
const CARD_COLOR: Record<CardTone, keyof typeof theme> = {
  text: 'text',
  muted: 'muted',
  faint: 'faint',
  accent: 'accent',
  warn: 'warn',
  error: 'err',
  curve1: 'accent',
  curve2: 'accent2',
  curve3: 'ok',
  curve4: 'buffText',
};

/**
 * The card under a tool row (see cardLines). JSON sits in a panel, as a code block does; a screen reader gets no
 * panel.
 */
function ToolCard({ card, width }: { card: CardDisplay; width: number }) {
  const plain = screenReader();
  const panel = card.kind === 'json' && !plain;
  const lines = cardLines(card, {
    // The panel pads a column either side.
    width: panel ? width - 2 : width,
    plain,
    now: Date.now(),
    links: linksEnabled(),
  });
  const drawn = lines.map((line, i) => (
    <Text key={i}>
      {line.map((seg, j) => (
        <Text key={j} color={theme[CARD_COLOR[seg.tone]]}>
          {seg.href ? fileLink(seg.href, seg.text) : seg.text}
        </Text>
      ))}
    </Text>
  ));
  return panel ? <Panel bg={theme.panel2}>{drawn}</Panel> : <Box flexDirection="column">{drawn}</Box>;
}

/** Tool output (a diff, a written file) folds to its first lines; ctrl+o expands it. */
const DISPLAY_FOLD = 10;
function ToolDisplay({ text, expanded }: { text: string; expanded?: boolean }) {
  const lines = detab(text).split('\n');
  const fold = !expanded && lines.length > DISPLAY_FOLD + 2;
  return (
    <Box marginTop={0}>
      <Panel bg={theme.panel2}>
        <Text>{(fold ? lines.slice(0, DISPLAY_FOLD) : lines).join('\n')}</Text>
        {fold ? <Text color={theme.faint}>… {lines.length - DISPLAY_FOLD} more lines · ctrl+o to expand</Text> : null}
      </Panel>
    </Box>
  );
}

const firstLine = (s: string) => truncateEnd(s.split('\n')[0], 160);

export type Tone = 'info' | 'accent' | 'warn' | 'error' | 'ok';
const toneColor: Record<Tone, string> = {
  info: theme.muted,
  accent: theme.accent,
  warn: theme.warn,
  error: theme.err,
  ok: theme.ok,
};
const toneIcon: Record<Tone, string> = { info: '·', accent: '·', warn: '▲', error: '✗', ok: '✓' };

export function Notice({ text, tone }: { text: string; tone: Tone }) {
  return (
    <Box marginBottom={1}>
      <Text color={toneColor[tone]}>
        {toneIcon[tone]} {detab(text)}
      </Text>
    </Box>
  );
}

const cacheColor = { good: theme.ok, fair: theme.warn, poor: theme.err } as const;

/**
 * The faint line under an answer: the model, then the turn line every surface shares (interaction/turnstats.ts), the
 * cache share coloured by how much was reused. With tool output expanded (ctrl+o) each model request gets a row, to
 * show where a slow turn's time went.
 */
export function StatsLine({
  model,
  stats,
  wallMs,
  expanded = false,
}: {
  model: string;
  stats: TurnStats;
  /** Whole turn, tools and approvals included: shown when it differs from model time. */
  wallMs?: number;
  expanded?: boolean;
}) {
  const summary = summarizeTurn(stats, wallMs);
  const parts = turnLineParts(summary);
  if (!parts.length) return null;
  return (
    <Box marginBottom={1} flexDirection="column">
      <Text color={theme.faint}>
        {'  '}
        {displayText(model)}
        {parts.map((p) => (
          <Fragment key={p.kind}>
            {' · '}
            {p.kind === 'cache' && summary.cacheShare !== undefined ? (
              <Text color={cacheColor[cacheTone(summary.cacheShare)]}>{p.text}</Text>
            ) : (
              p.text
            )}
          </Fragment>
        ))}
      </Text>
      {expanded
        ? formatRequestRows(stats).map((row) => (
            <Text key={row} color={theme.faint}>
              {'    '}
              {row}
            </Text>
          ))
        : null}
    </Box>
  );
}

/** How full the context is, as five segments shading from green to red: ▰▰▱▱▱. */
export function meter(pct: number, n = 5): string {
  const on = Math.max(pct > 0 ? 1 : 0, Math.min(n, Math.round((pct / 100) * n)));
  let out = '';
  for (let i = 0; i < n; i++)
    out +=
      i < on ? chalk.hex(colorAt([theme.ok, theme.warn, theme.err], i / (n - 1)))('▰') : chalk.hex(theme.border)('▱');
  return out;
}

// ── select list ─────────────────────────────────────────────────────────────

export interface SelectItem<T> {
  label: string;
  value: T;
  hint?: string;
  /** A sentence about the row, shown dimmed on the line under it and cut at the panel's width. */
  detail?: string;
  /** What the row stands under, in a list whose search finds several kinds of thing: rows of one heading are together. */
  heading?: string;
}

/**
 * The `1.`–`9.` before a picker row: typing that digit picks it, which works only while no filter is typed (digits
 * then filter). Later rows get blanks so the labels line up; a filtered list gets nothing.
 */
export function digitPrefix(index: number, filter: string): string {
  if (filter) return '';
  return index < 9 ? `${index + 1}. ` : '   ';
}

/**
 * The index of the row a typed digit picks, if any. A digit picks only while no filter is typed, and only a row the
 * picker is showing: with two-line rows six fit, and 8 must not resume a conversation that is not on screen.
 */
export function digitPick(
  input: string,
  window: { filter: string; offset: number; visible: number; count: number },
): number | undefined {
  if (window.filter || !/^[1-9]$/.test(input)) return undefined;
  const index = Number(input) - 1;
  const end = Math.min(window.count, window.offset + window.visible);
  return index >= window.offset && index < end ? index : undefined;
}

/** Items whose label, hint or detail contains every word of `filter` (any case), in their original order. */
export function filterItems<T>(items: SelectItem<T>[], filter: string): SelectItem<T>[] {
  const words = folded(filter).split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter((it) => {
    const hay = folded(`${it.label} ${it.hint ?? ''} ${it.detail ?? ''}`);
    return words.every((w) => hay.includes(w));
  });
}

/** Which of a list's rows to show for what is typed, and in what order. */
type SelectSearch<T> = (items: SelectItem<T>[], filter: string) => SelectItem<T>[];

/** Where a Select is in its items: the row the cursor is on, among those the typed filter leaves. */
interface SelectState<T> {
  items: SelectItem<T>[];
  at: number;
  filter: string;
}

/** The lines to count for each row of these items: a detail takes a second one. */
const rowLines = (items: SelectItem<unknown>[]) => (items.some((it) => it.detail) ? 2 : 1);

/** The keys a Select names under its rows. */
const selectKeys = (filter: string) =>
  filter ? '↑↓ select · enter confirm · esc clear filter' : '↑↓ select · type to filter · enter confirm · esc cancel';

/** The lines a Select's rows may take, and whether there is room for its blank ones. */
function selectFit(items: SelectItem<unknown>[], width: number, rows: number): { rows: number; spaced: boolean } {
  const keys = Math.max(...['', 'x'].map((filter) => textRows([selectKeys(filter)], width - PANEL_EDGE)));
  // The title and the filter's line, counted before anything is typed so that the first letter doesn't move the list.
  const want = Math.min(12, items.length * rowLines(items));
  return listFit({ rows, around: 2 + keys, blanks: 2, want, least: 6 });
}

/** The fewest lines a Select's rows have when their headings are drawn too: with fewer, the rows need them all. */
const HEADED_LINES = 6;

/**
 * What a Select shows for its state: the rows the filter leaves, whether their headings are drawn, how many rows fit,
 * the cursor's row and the first one. The first row drawn has its heading over it, wherever the list is scrolled to, so
 * the headings never take more lines than there are of them.
 */
function selectWindow<T>({ items, at, filter }: SelectState<T>, lines: number, search: SelectSearch<T>) {
  const shown = search(items, filter);
  const headings = new Set(shown.flatMap((it) => it.heading ?? [])).size;
  const isHeaded = headings > 0 && lines >= HEADED_LINES;
  const visible = Math.max(1, Math.floor((lines - (isHeaded ? headings : 0)) / rowLines(shown)));
  const cur = Math.min(at, Math.max(0, shown.length - 1));
  const offset = Math.max(0, Math.min(cur - Math.floor(visible / 2), shown.length - visible));
  return { shown, isHeaded, visible, cur, offset };
}

/**
 * A list to choose from: /rewind, /delete, /resume. A choice restores files, deletes messages or changes the
 * conversation, so Enter or a number typed ahead of the list chooses nothing. `items` must be the same array on every
 * render: a new one is a new list, whose first keys were typed for the old one.
 */
export function Select<T>({
  title,
  items,
  onSelect,
  onCancel,
  initial = 0,
  search = filterItems,
  width = Number.POSITIVE_INFINITY,
  rows = Number.POSITIVE_INFINITY,
}: {
  title: string;
  items: SelectItem<T>[];
  onSelect: (v: T) => void;
  onCancel: () => void;
  initial?: number;
  /** What typing leaves of the items, which then have no numbers; left out, those that hold every word, in their own order. */
  search?: SelectSearch<T>;
  /** The columns the picker has, its bar and padding included. */
  width?: number;
  /** The rows it may take, so the highlighted row and the keys stay on a short screen. */
  rows?: number;
}) {
  // Typing narrows the list. Digits pick an item by number until you start typing a filter, but not in a list that is
  // there to be searched: "3d" would run its third row.
  const isNumbered = search === filterItems;
  const opened: SelectState<T> = { items, at: initial, filter: '' };
  const [drawn, latest, keep] = useKeyState(opened);
  // A pick can open another list in this one's place, which what was typed here must not narrow.
  const inThisList = (state: SelectState<T>) => (state.items === items ? state : opened);
  const now = () => inThisList(latest());
  const setState = (to: { at: number; filter: string }) => keep({ items, ...to });
  const state = inThisList(drawn);
  const { filter } = state;
  const fit = selectFit(items, width, rows);
  const { shown, isHeaded, visible, cur, offset } = selectWindow(state, fit.rows, search);
  // Rows with headings are not all the list's own (ctrl+p's conversations), so there is no whole to count them against.
  const count = shown.some((it) => it.heading) ? '' : `  ${shown.length} of ${items.length}`;
  // The items already answered for: the keys after an answer in the same read are not another one.
  const answered = useRef<SelectItem<T>[]>(undefined);
  // The Enter that opened the list, held, must not pick from it, nor a held ctrl+p move its cursor.
  const heldSinceBefore = useHeldSinceBefore(items);
  const shownFor = useShownFor(items);
  useAnswerKeys(true);
  useKeyInput(
    eachKey((input, key) => {
      if (answered.current === items) return;
      const { filter } = now();
      const { shown, visible, cur, offset } = selectWindow(now(), fit.rows, search);
      const n = shown.length;
      const pick = (item: SelectItem<T>) => {
        if (!canAnswerApproval(key, shownFor())) return;
        answered.current = items;
        onSelect(item.value);
      };
      const digit = isNumbered ? digitPick(input, { filter, offset, visible, count: n }) : undefined;
      const isCtrlP = key.ctrl && input === 'p';
      if ((key.return || key.escape || isCtrlP || digit !== undefined) && heldSinceBefore()) return;
      if (key.upArrow || isCtrlP) setState({ filter, at: n ? (cur - 1 + n) % n : 0 });
      else if (key.downArrow || (key.ctrl && input === 'n')) setState({ filter, at: n ? (cur + 1) % n : 0 });
      else if (key.return) {
        if (n) pick(shown[cur]);
      } else if (key.escape) {
        if (filter) return setState({ filter: '', at: 0 });
        answered.current = items;
        onCancel();
      } else if (key.backspace || key.delete) setState({ filter: filter.slice(0, -1), at: 0 });
      else if (key.ctrl && input === 'u') setState({ filter: '', at: 0 });
      else if (digit !== undefined) pick(shown[digit]);
      else if (input && !key.ctrl && !key.meta && !key.tab && /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(input))
        setState({ filter: filter + input, at: 0 });
    }),
    {
      onPaste: (raw) => {
        const text = pastedLine(raw);
        if (text && answered.current !== items) setState({ filter: now().filter + text, at: 0 });
      },
    },
  );
  return (
    <Panel bar={theme.accent} paddingY={fit.spaced ? 1 : 0}>
      <Text bold color={theme.cream} wrap="truncate-end">
        {displayText(title)}
      </Text>
      {filter ? (
        <Text wrap="truncate-end">
          <Text color={theme.accent}>filter: </Text>
          <Text color={theme.cream}>{filter}</Text>
          <Text color={theme.faint}>{count}</Text>
        </Text>
      ) : null}
      {!shown.length ? <Text color={theme.faint}> nothing matches</Text> : null}
      {shown.slice(offset, offset + visible).map((it, k) => {
        const idx = offset + k;
        const sel = idx === cur;
        const prefix = isNumbered ? digitPrefix(idx, filter) : '';
        const heading = isHeaded && (k === 0 || it.heading !== shown[idx - 1].heading) ? it.heading : undefined;
        return (
          <Box key={idx} flexDirection="column">
            {heading ? (
              <Text color={theme.muted} wrap="truncate-end">
                {heading}
              </Text>
            ) : null}
            <Text wrap="truncate-end">
              <Text color={sel ? theme.accent : theme.faint}>{sel ? '❯ ' : '  '}</Text>
              <Text color={theme.faint}>{prefix}</Text>
              <Text color={sel ? theme.cream : theme.text}>{displayText(it.label)}</Text>
              {it.hint ? <Text color={theme.faint}> {displayText(it.hint)}</Text> : null}
            </Text>
            {it.detail ? (
              <Text color={theme.faint} wrap="truncate-end">
                {' '.repeat(2 + prefix.length)}
                {displayText(it.detail)}
              </Text>
            ) : null}
          </Box>
        );
      })}
      <Text color={theme.faint}>{selectKeys(filter)}</Text>
    </Panel>
  );
}

// ── memory review (end of chat) ─────────────────────────────────────────────

/**
 * Asks which facts to keep, each on one line with what can't be seen in it written out, since it is saved as it stands.
 * As in a Select, an Enter typed ahead saves nothing: `facts` must stay the same array.
 */
export function MemoryReview({ facts, onDone }: { facts: string[]; onDone: (keep: string[]) => void }) {
  const shownFor = useShownFor(facts);
  const [i, at, setI] = useKeyState(0);
  const [on, ticked, setOn] = useKeyState(facts.map(() => true));
  // The facts already answered for: a second Enter in the read that answered would save them twice.
  const answered = useRef<string[]>(undefined);
  const answer = (keep: string[]) => {
    if (answered.current === facts) return;
    answered.current = facts;
    onDone(keep);
  };
  // A key held since before quail asked, such as the Escape that stopped the last turn, must not answer.
  const heldSinceBefore = useHeldSinceBefore(facts);
  useAnswerKeys();
  useKeyInput((input, key) => {
    if (heldSinceBefore()) return;
    if (key.upArrow) setI((at() - 1 + facts.length) % facts.length);
    else if (key.downArrow) setI((at() + 1) % facts.length);
    else if (input === ' ') setOn(ticked().map((v, k) => (k === at() ? !v : v)));
    else if (key.return) {
      if (canAnswerApproval(key, shownFor())) answer(facts.filter((_, k) => ticked()[k]));
    } else if (key.escape) answer([]);
  });
  return (
    <Panel bar={theme.accent} paddingY={1} marginBottom={1}>
      <Text bold color={theme.cream}>
        Remember these for next time?
      </Text>
      {facts.map((f, k) => (
        <Text key={k}>
          <Text color={k === i ? theme.accent : theme.faint}>{k === i ? '❯ ' : '  '}</Text>
          <Text color={on[k] ? theme.ok : theme.faint}>{on[k] ? '◉ ' : '○ '}</Text>
          <Text color={on[k] ? theme.text : theme.faint}>{nameInOneLine(f)}</Text>
        </Text>
      ))}
      <Text color={theme.faint}>space toggle · enter save selected · esc skip</Text>
    </Panel>
  );
}
