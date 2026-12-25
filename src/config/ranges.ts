/**
 * The lowest and highest value of each limited number: the config check and the settings panel hold to the same ones.
 * A file of its own that imports nothing, because fields.ts reads it as it loads, and check.ts leads back to fields.ts.
 */
export const RANGES: Record<string, [number, number]> = {
  'compaction.trigger': [0.05, 1],
  'compaction.target': [0.05, 1],
  'compaction.cooldownSteps': [0, 1000],
  'ui.notifyAfter': [0, 86_400],
  'voice.maxSeconds': [1, 600],
  'voice.threads': [1, 16],
  'voice.rate': [0, 500],
  maxSteps: [1, 10_000],
  escalateAfter: [0, 20],
  telemetryDays: [0, 3650],
  checkpointDays: [0, 3650],
  'local.port': [1, 65_535],
};
