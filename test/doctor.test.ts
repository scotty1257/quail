import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { doctorReport, runDoctor } from '../src/doctor';

describe('doctor', () => {
  it('reports an unreachable server and config issues without throwing', async () => {
    const config = { ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9', configIssues: [{ path: 'ui.mosue', message: 'unknown setting' }] };
    const checks = await runDoctor(config, { tty: { isTTY: true, columns: 100 } });
    const by = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(by['Node.js'].status).toBe('ok');
    expect(by.Ollama.status).toBe('fail');
    expect(by.Ollama.fix).toContain('ollama serve');
    expect(by.Terminal.status).toBe('ok');
    const text = doctorReport(checks);
    expect(text).toMatch(/✗ Ollama/);
    expect(text).toMatch(/\d+ problems?/);
  });
});
