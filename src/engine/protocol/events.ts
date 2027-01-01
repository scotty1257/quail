import { z } from 'zod';
import type { AgentEvent } from '../../agent/events';
import {
  CARD_MAX_CALC_LINES,
  CARD_MAX_CELL,
  CARD_MAX_CODE,
  CARD_MAX_COLUMN_LABEL,
  CARD_MAX_COLUMNS,
  CARD_MAX_DESCRIPTION,
  CARD_MAX_FILES,
  CARD_MAX_HITS,
  CARD_MAX_ITEM_TEXT,
  CARD_MAX_ITEMS,
  CARD_MAX_JSON,
  CARD_MAX_LINE,
  CARD_MAX_PATH,
  CARD_MAX_PROBLEMS,
  CARD_MAX_ROWS,
  CARD_MAX_TITLE,
  CARD_MAX_ZONES,
  isCardLine,
  isGraphFormula,
  isTimeZone,
  readCardDisplay,
} from '../../interaction/card';
import { isSourceTitle, isSourceUrl, SOURCES_MAX } from '../../interaction/citations';
import {
  ASSET_KINDS,
  FINANCE_CURRENCY_PATTERN,
  FINANCE_MAX_DECIMALS,
  FINANCE_MAX_EXCHANGE,
  FINANCE_MAX_NAME,
  FINANCE_MAX_PERIODS,
  FINANCE_MAX_POINTS,
  FINANCE_MAX_QUOTES,
  FINANCE_MAX_SECONDS,
  FINANCE_MAX_SERIES,
  FINANCE_MAX_SUMMARY,
  FINANCE_MAX_TIME,
  FINANCE_MAX_ZONE,
  FINANCE_RANGES,
  FINANCE_SYMBOL_PATTERN,
  FINANCE_ZONE_PATTERN,
  isFinanceWebsite,
  MARKET_STATES,
} from '../../interaction/finance';
import { GRAPH_MAX_CURVES, GRAPH_MAX_X, GRAPH_MAX_Y, isSpan } from '../../interaction/graphmath';
import { SHOWN_IMAGE_MIMES } from '../../interaction/images';
import {
  MAP_MAX_ELEVATION,
  MAP_MAX_LABEL,
  MAP_MAX_MEASURE,
  MAP_MAX_POINTS,
  MAP_MAX_PROFILE,
  MAP_MAX_ROUTE,
  MAP_MAX_STEP_TEXT,
  MAP_MAX_STEPS,
  MAP_TURNS,
} from '../../interaction/map';
import { type PlaceDetails, readPlaceDetails } from '../../interaction/placedetails';
import { isPlainLine } from '../../interaction/plainline';
import { QUESTION_LIMITS } from '../../interaction/question';
import { SPENT_ON } from '../../interaction/turnstats';
import {
  hoursInOrder,
  isWeatherDate,
  SUN_TIME_PATTERN,
  WEATHER_MAX_CODE,
  WEATHER_MAX_DAYS,
  WEATHER_MAX_HOURS,
  WEATHER_MAX_LABEL,
  WEATHER_MAX_TEMP,
  WEATHER_MAX_WIND,
  WEATHER_PARTS,
} from '../../interaction/weather';
import { LETTERS, mockupSummarySchema } from '../../mockup/store';
import { sceneSchema } from '../../model3d/scene';
import { answerSchema, modeSchema, sentImageId } from './intents';

const count = z.number().int().nonnegative();
const positive = z.number().int().positive();
const riskSchema = z.enum(['safe', 'network', 'write', 'exec']);
const thinkSchema = z.union([z.boolean(), z.enum(['low', 'medium', 'high'])]);
/**
 * The answers an approval.requested may offer. `pick` (1.13) is offered only by a request that carries a question, and
 * `picks` (1.31) in its place by one whose question takes several options.
 */
const choiceSchema = z.enum(['yes', 'always', 'project', 'no', 'feedback', 'edit', 'pick', 'picks']);
/**
 * One line of a question, as readQuestion bounds it: never empty and at most `max` UTF-16 units, which is what
 * headText cuts to. zod's `.max()` counts code points, which would let a line of emoji through at twice the cap, so
 * the length is checked directly (as mapLabel's is).
 */
const questionLine = (max: number) =>
  z
    .string()
    .min(1)
    .refine((line) => line.length <= max);

/**
 * A question from ask_user (src/interaction/question.ts Question), as approval.requested carries it. Strict, with the
 * option count the tool accepts: a client draws one button per option and answers by its number, so a list it could
 * not have been asked refuses the frame. The text and each option are bounded as readQuestion bounds them, so a frame
 * cannot fill a client's card with text the engine would never send, and every question readQuestion gives passes.
 */
const questionSchema = z.strictObject({
  text: questionLine(QUESTION_LIMITS.questionChars),
  options: z
    .array(questionLine(QUESTION_LIMITS.optionChars))
    .min(QUESTION_LIMITS.minOptions)
    .max(QUESTION_LIMITS.maxOptions),
  /** 1.31: several options may be ticked. Left out, and never false, for a question that takes one. */
  multiple: z.literal(true).optional(),
});

const planStepSchema = z.strictObject({
  text: z.string(),
  status: z.enum(['pending', 'in_progress', 'done']),
});

/*
 * The engine-shaped payloads below are loose: the protocol checks the fields the app and the transcript read, and
 * lets the rest through, so an engine that adds a field doesn't break the protocol.
 */

/** A chat message from the engine. */
const messageSchema = z.looseObject({ role: z.string(), content: z.string() });

/** What the engine reports for one model request (llm/backend.ts RequestMetrics). */
const requestMetricsSchema = z.looseObject({
  backend: z.string(),
  promptTokens: count,
  cachedTokens: count,
  cachedEstimated: z.boolean(),
  evaluatedTokens: count,
  prefillMs: z.number(),
  decodeTokens: count,
  decodeMs: z.number(),
  reasoningTokens: count,
  loadMs: z.number(),
  reloaded: z.boolean(),
  wallMs: z.number(),
  ttftMs: z.number(),
});

/** The request stats the engine attaches to an assistant message (llm/client.ts Stats). */
const statsSchema = z.looseObject({
  promptTokens: count,
  evalTokens: count,
  tokensPerSec: z.number(),
  seconds: z.number(),
  metrics: requestMetricsSchema,
  recoveredCalls: count,
});

const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);
/**
 * One line of plain text (isPlainLine): no control characters, so nothing a tool found can steer a terminal or break a
 * row, and none of the marks that turn the reading direction round, so a name reads as it is written. zod's `.max()`
 * counts code points, which would let 41 to 80 emoji through; the cap is in UTF-16 units, as the Swift decoder measures
 * it too.
 */
const mapLabel = z.string().refine((text) => isPlainLine(text, MAP_MAX_LABEL));
/** A route's length in metres or its time in seconds. */
const mapMeasure = z.number().min(0).max(MAP_MAX_MEASURE);
const mapPoint = { lat: latitude, lon: longitude, label: mapLabel };
/** What is known about a numbered place, by the reader the page uses, so the two never disagree. */
const placeDetails = z.custom<PlaceDetails>((v) => readPlaceDetails(v) !== undefined);

/** One direction of a route. */
const mapStep = z.strictObject({
  text: z
    .string()
    .min(1)
    .refine((text) => isPlainLine(text, MAP_MAX_STEP_TEXT)),
  distance: mapMeasure,
  turn: z.enum(MAP_TURNS),
});
const elevation = z.number().min(-MAP_MAX_ELEVATION).max(MAP_MAX_ELEVATION);

/**
 * The map a place or route result carries for the clients (src/interaction/map.ts MapDisplay, whose readMapDisplay
 * applies the same rules by hand for the page). Strict all the way down, unlike the rest of a tool result: a client
 * draws this, so a coordinate out of range, an unknown key or a list over its cap refuses the frame.
 */
const mapDisplaySchema = z
  .strictObject({
    kind: z.literal('map'),
    points: z.array(z.strictObject({ ...mapPoint, details: placeDetails.optional() })).max(MAP_MAX_POINTS),
    origin: z.strictObject({ ...mapPoint, you: z.boolean() }).optional(),
    route: z
      .array(z.tuple([latitude, longitude]))
      .min(2)
      .max(MAP_MAX_ROUTE)
      .optional(),
    travel: z.enum(['car', 'bike', 'foot']).optional(),
    distance: mapMeasure.optional(),
    duration: mapMeasure.optional(),
    steps: z.array(mapStep).max(MAP_MAX_STEPS).optional(),
    profile: z.array(elevation).min(2).max(MAP_MAX_PROFILE).optional(),
    climb: mapMeasure.optional(),
    descent: mapMeasure.optional(),
  })
  .refine((map) => map.points.length > 0 || map.origin !== undefined)
  .refine((map) => map.profile === undefined || map.route !== undefined);

/** A temperature on a weather card, in °C or °F. */
const weatherTemp = z.number().min(-WEATHER_MAX_TEMP).max(WEATHER_MAX_TEMP);
/** A WMO weather code. */
const weatherCode = z.number().int().min(0).max(WEATHER_MAX_CODE);

/** The hours of a part of one day on a weather card, in order. */
const weatherHours = z.strictObject({
  date: z.string().refine(isWeatherDate),
  part: z.enum(WEATHER_PARTS),
  list: z
    .array(
      z.strictObject({
        hour: z.number().int().min(0).max(23),
        temp: weatherTemp,
        code: weatherCode,
        rain: z.number().min(0).max(100).optional(),
        day: z.boolean(),
      }),
    )
    .min(1)
    .max(WEATHER_MAX_HOURS)
    .refine(hoursInOrder),
});

/**
 * The forecast a weather result carries for the clients' weather card (1.18, `sunrise` 1.21, `hours` 1.26;
 * src/interaction/weather.ts WeatherDisplay, whose readWeatherDisplay applies the same rules by hand for the page).
 * Strict like the map: a client draws this, so an unknown key, a number out of range, a date that is not a real day or
 * hours of a day it doesn't have refuses the frame.
 */
const weatherDisplaySchema = z
  .strictObject({
    kind: z.literal('weather'),
    place: mapLabel.refine((text) => text.length <= WEATHER_MAX_LABEL),
    imperial: z.boolean(),
    at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    now: z
      .strictObject({
        temp: weatherTemp,
        feels: weatherTemp,
        code: weatherCode,
        wind: z.number().min(0).max(WEATHER_MAX_WIND),
        day: z.boolean(),
      })
      .optional(),
    days: z
      .array(
        z.strictObject({
          date: z.string().refine(isWeatherDate),
          code: weatherCode,
          hi: weatherTemp,
          lo: weatherTemp,
          rain: z.number().min(0).max(100).optional(),
          sunrise: z.string().regex(SUN_TIME_PATTERN).optional(),
          sunset: z.string().regex(SUN_TIME_PATTERN),
        }),
      )
      .min(1)
      .max(WEATHER_MAX_DAYS),
    hours: weatherHours.optional(),
  })
  .refine(({ hours, days }) => hours === undefined || days.some((day) => day.date === hours.date));

/** One line of plain text on a finance card, by the check its reader uses. */
const financeText = (max: number) => z.string().refine((text) => isPlainLine(text, max));
const financeName = financeText(FINANCE_MAX_NAME).min(1);
/** An exchange's name, or the label of a year or a quarter. */
const financeShortLabel = financeText(FINANCE_MAX_EXCHANGE).min(1);
const financeSymbol = z.string().regex(FINANCE_SYMBOL_PATTERN);
const financeCurrency = z.string().regex(FINANCE_CURRENCY_PATTERN);
const financeRange = z.enum(FINANCE_RANGES);
/** A moment in milliseconds that a Date holds: a client's date formatter throws on a later one. */
const financeTime = count.max(FINANCE_MAX_TIME);
const positivePrice = z.number().positive();

/** One quote of the assets in `asset`, whose every price (its closes and its bounds included) is a `price`. */
const quoteSchema = <A extends z.ZodEnum | z.ZodLiteral>(asset: A, price: z.ZodNumber) =>
  z.strictObject({
    symbol: financeSymbol,
    name: financeName,
    exchange: financeShortLabel,
    asset,
    currency: financeCurrency,
    decimals: count.max(FINANCE_MAX_DECIMALS),
    price,
    previousClose: price,
    marketTime: financeTime,
    zone: z.string().max(FINANCE_MAX_ZONE).regex(FINANCE_ZONE_PATTERN).optional(),
    state: z.enum(MARKET_STATES),
    dayLow: price.optional(),
    dayHigh: price.optional(),
    yearLow: price.optional(),
    yearHigh: price.optional(),
    volume: z.number().nonnegative().optional(),
    series: z
      .array(
        z
          .strictObject({
            range: financeRange,
            t: z.array(z.number().min(-FINANCE_MAX_SECONDS).max(FINANCE_MAX_SECONDS)).min(2).max(FINANCE_MAX_POINTS),
            c: z.array(price).min(2).max(FINANCE_MAX_POINTS),
          })
          .refine((series) => series.t.length === series.c.length),
      )
      .max(FINANCE_MAX_SERIES),
  });

const quoteDisplaySchema = z.strictObject({
  kind: z.literal('quote'),
  at: financeTime,
  range: financeRange,
  quotes: z
    .array(
      z.discriminatedUnion('asset', [
        // Only a future's price may be zero or below, as oil's was in April 2020.
        quoteSchema(z.literal('future'), z.number()),
        quoteSchema(z.enum(ASSET_KINDS).exclude(['future']), positivePrice),
      ]),
    )
    .min(1)
    .max(FINANCE_MAX_QUOTES),
});

const companyPeriods = z
  .array(z.strictObject({ label: financeShortLabel, revenue: z.number(), earnings: z.number() }))
  .max(FINANCE_MAX_PERIODS);

const companyDisplaySchema = z.strictObject({
  kind: z.literal('company'),
  at: financeTime,
  symbol: financeSymbol,
  name: financeName,
  exchange: financeShortLabel,
  currency: financeCurrency,
  price: positivePrice,
  previousClose: positivePrice,
  sector: financeText(FINANCE_MAX_NAME).optional(),
  industry: financeText(FINANCE_MAX_NAME).optional(),
  country: financeText(FINANCE_MAX_NAME).optional(),
  employees: count.optional(),
  summary: financeText(FINANCE_MAX_SUMMARY).optional(),
  website: z.string().refine(isFinanceWebsite).optional(),
  facts: z.strictObject({
    marketCap: z.number().optional(),
    pe: z.number().optional(),
    forwardPe: z.number().optional(),
    eps: z.number().optional(),
    dividendYield: z.number().optional(),
    beta: z.number().optional(),
    profitMargin: z.number().optional(),
    revenueGrowth: z.number().optional(),
    yearLow: positivePrice.optional(),
    yearHigh: positivePrice.optional(),
  }),
  nextEarnings: z.string().refine(isWeatherDate).optional(),
  financialCurrency: financeCurrency.optional(),
  years: companyPeriods,
  quarters: companyPeriods,
});

/**
 * The prices or company figures a finance result carries for the clients' finance card (1.23;
 * src/interaction/finance.ts FinanceDisplay, whose readFinanceDisplay applies the same rules by hand for the page).
 * Strict like the map: a client draws this, so an unknown key, a number that is not finite, a label with a control
 * character or a website that is not https refuses the frame.
 */
const financeDisplaySchema = z.discriminatedUnion('kind', [quoteDisplaySchema, companyDisplaySchema]);

/** A line of plain text on a card, which only a table cell or a matched line may leave empty. */
const cardLine = (max: number) => z.string().refine((text) => isCardLine(text, max));
const cardText = (max: number) => cardLine(max).min(1);
const cardTitle = cardText(CARD_MAX_TITLE);
const flag = z.literal(true).optional();
const leftOut = positive.optional();
/**
 * For the rules that span fields (row widths and the table's text, spans and totals, JSON's validity and depth), the
 * card's own reader is the refinement, so they are written once.
 */
const readable = (card: unknown) => readCardDisplay(card) !== undefined;

const tableCardSchema = z
  .strictObject({
    kind: z.literal('table'),
    title: cardTitle.optional(),
    columns: z
      .array(z.strictObject({ label: cardText(CARD_MAX_COLUMN_LABEL), numeric: flag }))
      .min(1)
      .max(CARD_MAX_COLUMNS),
    rows: z
      .array(z.array(z.union([z.null(), z.boolean(), z.number(), cardLine(CARD_MAX_CELL)])).max(CARD_MAX_COLUMNS))
      .max(CARD_MAX_ROWS),
    more: leftOut,
  })
  .refine(readable);

const calcCardSchema = z.strictObject({
  kind: z.literal('calc'),
  lines: z
    .array(z.strictObject({ expression: cardText(CARD_MAX_LINE), result: cardText(CARD_MAX_LINE) }))
    .min(1)
    .max(CARD_MAX_CALC_LINES),
  more: leftOut,
});

const pageCardSchema = z.strictObject({
  kind: z.literal('page'),
  url: z.string().refine(isSourceUrl),
  site: cardText(CARD_MAX_LINE),
  title: cardText(CARD_MAX_LINE),
  description: cardText(CARD_MAX_DESCRIPTION).optional(),
  words: count,
  minutes: count,
  published: z.string().refine(isWeatherDate).optional(),
  cut: flag,
});

const listCardSchema = z.strictObject({
  kind: z.literal('list'),
  of: z.enum(['todos', 'notes', 'memories']),
  items: z
    .array(
      z.strictObject({
        id: count,
        text: cardText(CARD_MAX_ITEM_TEXT),
        due: cardText(CARD_MAX_CODE).optional(),
        done: flag,
        created: count.optional(),
      }),
    )
    .max(CARD_MAX_ITEMS),
  changed: count.optional(),
  more: leftOut,
});

const matchesCardSchema = z
  .strictObject({
    kind: z.literal('matches'),
    query: cardText(CARD_MAX_LINE).optional(),
    files: z
      .array(
        z.strictObject({
          path: cardText(CARD_MAX_PATH),
          hits: z
            .array(
              z.strictObject({
                line: positive,
                text: cardLine(CARD_MAX_DESCRIPTION),
                spans: z.array(z.tuple([count, count])).optional(),
              }),
            )
            .min(1)
            .max(CARD_MAX_HITS),
        }),
      )
      .min(1)
      .max(CARD_MAX_FILES),
    total: count,
    more: leftOut,
    partial: flag,
  })
  .refine(readable);

const problemsCardSchema = z.strictObject({
  kind: z.literal('problems'),
  items: z
    .array(
      z.strictObject({
        file: cardText(CARD_MAX_PATH),
        line: positive.optional(),
        column: positive.optional(),
        severity: z.enum(['error', 'warning']),
        message: cardText(CARD_MAX_DESCRIPTION),
        code: cardText(CARD_MAX_CODE).optional(),
      }),
    )
    .min(1)
    .max(CARD_MAX_PROBLEMS),
  more: leftOut,
});

const jsonCardSchema = z
  .strictObject({ kind: z.literal('json'), text: z.string().max(CARD_MAX_JSON) })
  .refine(readable);

const clockCardSchema = z.strictObject({
  kind: z.literal('clock'),
  // The last millisecond a JavaScript Date holds.
  at: count.max(8_640_000_000_000_000),
  zones: z
    .array(z.strictObject({ label: cardTitle, timeZone: z.string().refine(isTimeZone) }))
    .min(1)
    .max(CARD_MAX_ZONES),
});

const rangeWithin = (most: number) => z.tuple([z.number(), z.number()]).refine((v) => isSpan(v, most));

/** 1.41. */
const graphCardSchema = z.strictObject({
  kind: z.literal('graph'),
  formulas: z.array(z.string().refine(isGraphFormula)).min(1).max(GRAPH_MAX_CURVES),
  x: rangeWithin(GRAPH_MAX_X),
  y: rangeWithin(GRAPH_MAX_Y),
});

/**
 * The display card a tool result carries for the clients (1.24; src/interaction/card.ts CardDisplay, whose
 * readCardDisplay applies the same rules by hand for the page). Strict like the map: a client draws this, so an unknown
 * key, a list over its cap or a string with a control character refuses the frame.
 */
const cardDisplaySchema = z.discriminatedUnion('kind', [
  tableCardSchema,
  calcCardSchema,
  pageCardSchema,
  listCardSchema,
  matchesCardSchema,
  problemsCardSchema,
  jsonCardSchema,
  clockCardSchema,
  graphCardSchema,
]);

/**
 * The sources a search result carries for the clients (src/interaction/citations.ts Source), numbered by position.
 * Strict like the map, and by the same predicates readSources uses, so the two never disagree: a client links to
 * what this lets through.
 */
const sourcesSchema = z
  .array(z.strictObject({ title: z.string().refine(isSourceTitle), url: z.string().refine(isSourceUrl) }))
  .min(1)
  .max(SOURCES_MAX);

/** The pictures a tool saved for the user (tools/registry.ts ShownImage): paths only, the bytes travel on their own. */
const shownImagesSchema = z.array(z.strictObject({ path: z.string().min(1), mime: z.enum(SHOWN_IMAGE_MIMES) }));

/**
 * What the owner reads before they say yes (EffectShown in src/autonomy/effect.ts). Strict, so that nothing goes along
 * that a client doesn't show.
 */
const effectShownSchema = z.strictObject({
  title: z.string(),
  rows: z.array(z.strictObject({ label: z.string(), value: z.string() })),
  body: z.string().optional(),
  files: z
    .array(
      z.strictObject({
        name: z.string(),
        path: z.string(),
        size: z.number().int().nonnegative(),
        sha256: z.string(),
        start: z.string().optional(),
      }),
    )
    .readonly()
    .optional(),
});

/**
 * What a tool returned to the model (tools/registry.ts ToolResult), and the map, sources, pictures, forecast
 * (`weather`, 1.18), prices or company figures (`finance`, 1.23) and a display card (`card`, 1.24) it found for the
 * clients. `effect` (1.33) is the id of what the call did for the owner, such as a mail that was sent: its row, under
 * assistant.receipts, says what came of it and takes the Undo.
 */
const toolResultSchema = z.looseObject({
  output: z.string(),
  summary: z.string().optional(),
  map: mapDisplaySchema.optional(),
  sources: sourcesSchema.optional(),
  shownImages: shownImagesSchema.optional(),
  weather: weatherDisplaySchema.optional(),
  finance: financeDisplaySchema.optional(),
  card: cardDisplaySchema.optional(),
  effect: positive.optional(),
});

/**
 * One schema per AgentEvent type. The `satisfies` clause is the compile-time check: adding a type to AgentEvent without
 * a schema here fails `tsc`, and so does a schema for a type that no longer exists.
 */
const agentEventSchemas = {
  thinking: z.strictObject({ type: z.literal('thinking'), text: z.string() }),
  text: z.strictObject({ type: z.literal('text'), text: z.string() }),
  assistant: z.strictObject({ type: z.literal('assistant'), message: messageSchema, stats: statsSchema }),
  tool_start: z.strictObject({
    type: z.literal('tool_start'),
    id: z.string(),
    name: z.string(),
    label: z.string(),
    risk: riskSchema.optional(),
  }),
  tool_end: z.strictObject({
    type: z.literal('tool_end'),
    id: z.string(),
    name: z.string(),
    label: z.string(),
    result: toolResultSchema,
    ms: z.number(),
    risk: riskSchema.optional(),
  }),
  /** 1.19: the model is writing a call of this tool; `label` (its file) comes in a second event once it is known. */
  tool_draft: z.strictObject({ type: z.literal('tool_draft'), name: z.string(), label: z.string().optional() }),
  /** 1.30: the model has read `processed` of the prompt's `total` tokens and written nothing yet. Live only. */
  reading: z.strictObject({ type: z.literal('reading'), processed: count, total: positive }),
  compacting: z.strictObject({ type: z.literal('compacting') }),
  /**
   * `before` is how full the usable context was when the summary started, as a share of `Session.contextBudget`, so
   * 0.867 is 87% and a context that overflowed is above 1. It was declared a whole count, which refused every real
   * one: the stdio transport dropped the frame and a client never heard the compaction finish.
   */
  compacted: z.strictObject({ type: z.literal('compacted'), before: z.number().nonnegative() }),
  escalated: z.strictObject({
    type: z.literal('escalated'),
    from: z.string(),
    to: z.string(),
    reason: z.string(),
  }),
  /**
   * 1.28: what the turn paid for beside its replies, whose own cost is in their stats: `on` one thing, since the last
   * such event. `costUsd` is what providers said, absent when none did, and `costUnknown` that one did not say.
   */
  spent: z.strictObject({
    type: z.literal('spent'),
    on: z.enum(SPENT_ON),
    costUsd: z.number().nonnegative().optional(),
    costUnknown: z.literal(true).optional(),
  }),
  checkpoint: z.strictObject({ type: z.literal('checkpoint') }),
  tool_progress: z.strictObject({ type: z.literal('tool_progress'), id: z.string(), text: z.string() }),
  plan: z.strictObject({ type: z.literal('plan'), steps: z.array(planStepSchema) }),
  mode: z.strictObject({ type: z.literal('mode'), planMode: z.boolean(), auto: z.boolean() }),
  /**
   * `tone` (1.5): 'info' for a notice that only reports a step quail took on its own; 'accent' (1.10) for news about
   * the conversation that is not a problem (the hub reopened it from its last save); 'ok' (1.25) for what a slash
   * command did, and 'error' (1.25) for what one could not do; absent, a warning. `topic` (1.14) names the icon to
   * draw in place of the tone's mark; `chip` (1.14) is a short label to draw as a chip, with `text` as its explanation.
   */
  notice: z.strictObject({
    type: z.literal('notice'),
    text: z.string(),
    discard: z.boolean().optional(),
    ends: z.literal(true).optional(),
    tone: z.enum(['info', 'accent', 'ok', 'error']).optional(),
    topic: z.enum(['thinking']).optional(),
    chip: z.string().min(1).max(60).optional(),
  }),
  request: z.strictObject({ type: z.literal('request'), promptTokens: count, newTokens: count }),
} satisfies Record<AgentEvent['type'], z.ZodType>;

/** The body of an `event` frame: exactly one AgentEvent, as the engine emits it. */
export const agentEventSchema = z.discriminatedUnion('type', [
  agentEventSchemas.thinking,
  agentEventSchemas.text,
  agentEventSchemas.assistant,
  agentEventSchemas.tool_start,
  agentEventSchemas.tool_end,
  agentEventSchemas.tool_draft,
  agentEventSchemas.reading,
  agentEventSchemas.compacting,
  agentEventSchemas.compacted,
  agentEventSchemas.escalated,
  agentEventSchemas.spent,
  agentEventSchemas.checkpoint,
  agentEventSchemas.tool_progress,
  agentEventSchemas.plan,
  agentEventSchemas.mode,
  agentEventSchemas.notice,
  agentEventSchemas.request,
]);

/**
 * The body of an `event` frame that is a session-level change rather than a transcript event: turn boundaries,
 * approvals, the queue, the status line and session lifecycle.
 */
export const controllerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('turn.started'),
    turnId: z.string(),
    input: z.string(),
    /**
     * 1.25: the slash command that started the turn, as it was typed; `input` shows it too, not the prompt it stands
     * for. A client that sent a command which waited in the queue knows its message by it. Absent for a message the
     * owner typed, and in a replay.
     */
    line: z.string().optional(),
    /** 1.25: the ids of the images its message was sent with, live and in a replay; image.read serves one as `sent`. */
    images: z.array(sentImageId).optional(),
    /** 1.25: how many of its images the save could not give back, also when the message is sent again. */
    imagesGone: z.number().int().positive().optional(),
    /**
     * 1.30: the owner typed no words of the message: a prompt quail wrote (a briefing), text piped in alone, or
     * pictures alone. Live and in a replay. A client that gives the owner their own messages back leaves it out.
     */
    untyped: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal('turn.ended'),
    turnId: z.string(),
    outcome: z.enum(['done', 'interrupted', 'error']),
    /**
     * 1.3: the number of the message this turn stored, among the ones the owner typed (1 first); session.revise
     * names a message by it. Absent when the turn stored none: a message a hook blocked, a `!` shell run.
     */
    turn: z.number().int().positive().optional(),
    /**
     * 1.25: the message was not sent and waits in the queue again: it was stopped before a UserPromptSubmit hook had
     * let it through. A client takes it out of the conversation, as it shows in the queue.
     */
    queued: z.literal(true).optional(),
    /**
     * 1.29: the turn ended between two steps for a message that was sent into it (queue.send). The turn of that message
     * starts next and carries the work on, so a client says of neither that quail has finished until that one ends.
     */
    goesOn: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal('approval.requested'),
    decisionId: z.string(),
    tool: z.string(),
    label: z.string(),
    risk: riskSchema,
    preview: z.string().optional(),
    reason: z.string().optional(),
    rule: z.string().optional(),
    agent: z.string().optional(),
    /**
     * 1.25: every argument of a call with no preview to show instead, one to a line (`name: value`), as plain text;
     * the later lines of a value are indented, and a client that wraps lines indents the wrapped rows too. The label
     * often names only the first. A long value is cut, and the text says by how much. Not sent for a command, a plan
     * or a question, which show what they are another way.
     */
    args: z.string().optional(),
    /** A command the user may edit before it runs ('edit' is offered): its exact text, which the label may decorate. */
    command: z.string().optional(),
    /**
     * 1.25: the command keeps running in the background after its call. The label only ends in ` &`, which a command
     * that stops with its call can do too, so a client says it from this.
     */
    background: z.literal(true).optional(),
    /**
     * 1.8: after the sandbox blocked a command, the prefix that answering 'always' to rerunning it outside the
     * sandbox remembers for the session (`npm install -g`), so a client can name it as the terminal does. Sent only
     * for such a rerun, and only when it offers 'always' (after a taint there is no prefix and no 'always').
     */
    rerunPrefix: z.string().optional(),
    /**
     * 1.13: the request is a question the model put to the user (ask_user), not a call to allow: the question and its
     * 2 to 6 options, the model's recommendation first. A client lists the options in place of yes and no, and adds
     * a line for the user's own answer. Its `choices` are then exactly `pick`, `feedback` and `no`: the number of the
     * option chosen (`{ "pick": n }`, 1 first), the user's own words, or a skip. Sent only for a question.
     *
     * 1.31: a question with `multiple: true` takes several options, so a client lets the user tick them and send them
     * together, with their own words beside them if they like. Its `choices` are then exactly `picks`, `feedback` and
     * `no`, never `pick`: the numbers ticked (`{ "picks": { "options": [1, 3], "words": text } }`, `words` only when
     * there are some), words without a tick, or a skip.
     */
    question: questionSchema.optional(),
    /**
     * 1.33: the call acts for the owner where others may see it (a mail, an event), and this is what it would do, made
     * by code from its arguments and complete. A client shows all of it, wraps it and never cuts it: a yes is a yes to
     * this.
     */
    shown: effectShownSchema.optional(),
    choices: z.array(choiceSchema),
  }),
  /**
   * How the decision was settled, for every client. 1.13: `{ "pick": n }` when it was a question and option n won.
   * 1.31: `{ "picks": { "options": [n, …], "words"?: text } }` when it took several, in the order they were sent.
   */
  z.strictObject({ kind: z.literal('approval.answered'), decisionId: z.string(), answer: answerSchema }),
  z.strictObject({ kind: z.literal('approval.expired'), decisionId: z.string() }),
  /**
   * The messages that wait, oldest first. `ids` (1.25) names each of `items`, in their order, for `queue.send` and
   * `queue.recall`. `forOwner` (1.25) is the places in `items` of those that go only when a client sends one, whatever
   * turn ends. `images` (1.25) is how many images each of `items` has. `next` (1.29) is the place of the one that goes
   * into the running turn at its next step (queue.send). Each is left out when it would say nothing.
   */
  z.strictObject({
    kind: z.literal('queue.updated'),
    items: z.array(z.string()),
    ids: z.array(z.string()).optional(),
    forOwner: z.array(z.number().int().nonnegative()).optional(),
    images: z.array(z.number().int().nonnegative()).optional(),
    next: z.number().int().nonnegative().optional(),
  }),
  /**
   * The last three (1.3) are how full the context is, for a client's meter. `contextUsed` is the tokens the
   * conversation holds as the engine counts them: the server's measure of the last prompt and its reply, 0 until a
   * first reply is measured and after /clear. `contextLimit` is the window the engine budgets for the session's
   * model, and `contextCompactAt` the count past which it summarises before the next request. A limit the engine
   * cannot state is left out, and a client then shows the count alone.
   *
   * `busy` (1.3) comes when a command that holds the conversation (/compact) starts, and again when it ends or is
   * stopped: true while it runs, as a turn's turn.started and turn.ended say for a turn. Absent, the frame says
   * nothing about it.
   *
   * `command` (1.25) comes with `busy: true` while a command writes the message it sends: its line, as it was typed,
   * for a client to show as the newest message until turn.started brings that message or `busy: false` says none came.
   *
   * `canStop` (1.25) comes beside a true `busy`, and only as false: files are going back (/rewind, /retry), which
   * turn.interrupt does not end, so a client offers no Stop. A frame with `busy` and without it says Stop works again.
   */
  z.strictObject({
    kind: z.literal('status.changed'),
    mode: modeSchema,
    auto: z.boolean(),
    planMode: z.boolean(),
    model: z.string(),
    think: thinkSchema,
    /**
     * The thinking levels the conversation's model takes, 1.9, in scale order: a client draws its Thinking menu from
     * this and offers nothing else. A client that gets none offers off and on.
     */
    thinkLevels: z.array(z.enum(['off', 'low', 'medium', 'high'])).optional(),
    /**
     * The conversation's title, 1.6: sent when it has one, so a page shows a rename of the open conversation. An empty
     * title says the conversation has none (after /clear in a client): a field left out means unchanged.
     */
    title: z.string().optional(),
    contextUsed: count.optional(),
    contextLimit: positive.optional(),
    contextCompactAt: positive.optional(),
    busy: z.boolean().optional(),
    command: z.string().optional(),
    canStop: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('session.saved'), sessionId: z.string() }),
  z.strictObject({ kind: z.literal('session.closed'), sessionId: z.string(), outcome: z.string() }),
  /** 1.1: a slash command asks the owner to choose (a list) or to decide (overwrite or not); prompt.answer replies. */
  z.strictObject({
    kind: z.literal('prompt.requested'),
    promptId: z.string(),
    type: z.enum(['pick', 'confirm']),
    title: z.string(),
    body: z.string().optional(),
    /** A git-style diff of what a confirm would overwrite. */
    patch: z.string().optional(),
    items: z.array(z.strictObject({ label: z.string(), value: z.string(), hint: z.string().optional() })),
  }),
  /** 1.1: the prompt was answered (from any client) or withdrawn; clients close it. */
  z.strictObject({ kind: z.literal('prompt.closed'), promptId: z.string() }),
  /** 1.1: the conversation was rewritten (/retry, /rewind): clear the transcript and fold the frames that follow. */
  z.strictObject({ kind: z.literal('transcript.reset') }),
  /**
   * 1.1: Markdown a slash command shows. Display only: it is not part of the conversation. `drawing` (1.35) is the job
   * id of the picture /image has started, for a client that shows it as it is drawn; the Markdown says so to any other.
   */
  z.strictObject({ kind: z.literal('command.output'), markdown: z.string(), drawing: z.string().optional() }),
  /**
   * 1.1: something only the client can do: copy text, save a file, open one of its own pages. A save carries the
   * file's name and, since /export html, its MIME type; a client that gets none saves Markdown, as before. A copy
   * carries a `copyId` (1.25), which the client names in copy.done once its clipboard took the text.
   */
  z.strictObject({
    kind: z.literal('client.effect'),
    effect: z.enum(['copy', 'save', 'open']),
    text: z.string().optional(),
    copyId: z.string().optional(),
    name: z.string().optional(),
    mime: z.string().optional(),
    surface: z.string().optional(),
    arg: z.string().optional(),
  }),
  /**
   * 1.4: the 3D viewer's scene, whole, whenever it changes (null: no part, or one a deny rule keeps from clients).
   * meshId is the part file's fingerprint: a viewer that doesn't hold that mesh fetches it with viewer.mesh. The
   * attach snapshot carries the current one, so the hub keeps no history of these.
   */
  z.strictObject({ kind: z.literal('viewer.scene'), scene: sceneSchema.nullable(), meshId: z.string().nullable() }),
  /**
   * 1.4: draw the scene off screen and answer with viewer.snapshot under this id. Never replayed: a client that
   * attaches later must not answer a request that may be long over.
   */
  z.strictObject({
    kind: z.literal('viewer.snapshot.requested'),
    snapshotId: z.string(),
    numbers: z.enum(['faces', 'edges', 'vertices', 'none']),
  }),
  /**
   * 1.9: the conversation's mockups as names, letters, widths, change times and picks, whenever they change. Never
   * the HTML: a pane fetches a version's page with mockup.html. The attach snapshot carries the current summary, so
   * the hub keeps no history of these.
   */
  z.strictObject({ kind: z.literal('mockups.changed'), mockups: mockupSummarySchema }),
  /**
   * 1.9: draw this version off screen and answer with mockup.picture under this id. Never replayed, as for
   * viewer.snapshot.requested.
   */
  z.strictObject({
    kind: z.literal('mockup.picture.requested'),
    pictureId: z.string(),
    set: z.string(),
    letter: z.enum(LETTERS),
  }),
]);
