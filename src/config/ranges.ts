/**
 * The lowest and highest value of each limited number: the config check, the settings panel and /tune hold to the same
 * ones. A table with a value per model ([tune.temperature], [local.ctxSize]) has the limits of each of its values. A
 * file of its own that imports nothing, because fields.ts reads it as it loads, and check.ts leads back to fields.ts.
 */
export const RANGES: Record<string, [number, number]> = {
  'compaction.trigger': [0.05, 1],
  'compaction.target': [0.05, 1],
  'compaction.cooldownSteps': [0, 1000],
  'ui.notifyAfter': [0, 86_400],
  'voice.maxSeconds': [1, 600],
  'voice.bestOf': [1, 4],
  'voice.rate': [0, 500],
  maxSteps: [1, 10_000],
  escalateAfter: [0, 20],
  telemetryDays: [0, 3650],
  checkpointDays: [0, 3650],
  // Dollars.
  'assistant.spendPerDay': [0, 100],
  'local.port': [1, 65_535],
  // A window below 8192 leaves no room for the system prompt and the tools. The top is for a GGUF that doesn't say what
  // the model was trained for.
  'local.ctxSize': [8192, 1_048_576],
  // llama-server cuts a physical batch to its logical one, which is 2048.
  'local.batchSize': [64, 2048],
  'tune.temperature': [0, 2],
  'tune.topP': [0, 1],
  'tune.topK': [0, 1000],
  'tune.minP': [0, 1],
  'tune.presencePenalty': [-2, 2],
  'tune.repeatPenalty': [0.5, 2],
};

/** The numbers of RANGES that count something, so 2.5 steps is as wrong as -2. */
const WHOLE_NUMBERS = new Set([
  'compaction.cooldownSteps',
  'local.port',
  'local.ctxSize',
  'local.batchSize',
  'tune.topK',
  'voice.bestOf',
  'escalateAfter',
  'telemetryDays',
  'checkpointDays',
]);

/** What a number may be. */
export interface Limits {
  min: number;
  max: number;
  integer: boolean;
}

/** The limits of the setting at `path`, which RANGES has. */
export function limitsOf(path: string): Limits {
  const [min, max] = RANGES[path];
  return { min, max, integer: WHOLE_NUMBERS.has(path) };
}

/** Whether `value` is a number the limits allow. NaN and the infinities are none. */
export function fits(value: unknown, { min, max, integer }: Limits): value is number {
  return typeof value === 'number' && value >= min && value <= max && (!integer || Number.isInteger(value));
}

/** What the limits allow, in words: "a whole number from 1 to 4". */
export const wantedNumber = ({ min, max, integer }: Limits): string =>
  `a ${integer ? 'whole ' : ''}number from ${min} to ${max}`;
