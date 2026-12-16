import { describe, expect, it } from 'vitest';
import type { TelemetryRecord } from '../src/telemetry';
import { statsByModel, statsReport } from '../src/telemetry/perf';

/** A request record whose step ran the given calls (each one a tool outcome). */
const rec = (tools?: TelemetryRecord['tools']) =>
  ({
    model: 'm',
    backend: 'ollama',
    session: 's',
    stepType: 'tool',
    promptTokens: 0,
    cachedTokens: 0,
    decodeMs: 0,
    decodeTokens: 0,
    parseFailures: 0,
    reloaded: false,
    ...(tools ? { tools } : {}),
  }) as TelemetryRecord;

describe('repairs in quail stats', () => {
  it('counts each repair per model, most frequent first', () => {
    const rs = [
      rec([{ tool: 'run_command', ok: true, repairs: ['bash→run_command'] }]),
      rec([
        { tool: 'run_command', ok: true, repairs: ['bash→run_command'] },
        { tool: 'read_file', ok: true, repairs: ['file_path→path'] },
      ]),
    ];
    expect(statsReport(statsByModel(rs), 7)).toContain('bash→run_command ×2, file_path→path ×1');
  });

  it('leaves the repairs line out when no call was repaired', () => {
    const rs = [rec([{ tool: 'read_file', ok: true }]), rec()];
    expect(statsReport(statsByModel(rs), 7)).not.toContain('repair');
  });
});
