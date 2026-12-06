import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/apple', () => ({
  todaysEvents: async () => ['9:00:00 AM — Standup', '2:00:00 PM — Dentist'],
  listReminders: async () => ['Call mom | Thursday, November 19, 2026 at 5:00:00 PM'],
}));

const realPlatform = process.platform;

/** Calendar and Reminders are read only on macOS, and CI runs on Linux, so each case pins the platform it means. */
function pretendPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

async function prompt() {
  process.env.QUAIL_DB = join(mkdtempSync(join(tmpdir(), 'today-')), 't.db');
  vi.resetModules();
  const store = await import('../src/store/db');
  store.addTodo('renew passport', '2026-12-01');
  const { briefingPrompt } = await import('../src/today');
  const { DEFAULTS } = await import('../src/config');
  return briefingPrompt({ ...DEFAULTS, location: '' });
}

describe('today briefing', () => {
  afterEach(() => pretendPlatform(realPlatform));

  it('gathers calendar, reminders and todos into the prompt on macOS', async () => {
    pretendPlatform('darwin');
    const p = await prompt();
    expect(p).toContain('Dentist');
    expect(p).toContain('Call mom');
    expect(p).toContain('renew passport (due 2026-12-01)');
    expect(p).toContain("Don't invent events");
  });

  it('leaves out the calendar and reminders elsewhere but keeps the todos', async () => {
    pretendPlatform('linux');
    const p = await prompt();
    expect(p).not.toContain('Dentist');
    expect(p).not.toContain('Call mom');
    expect(p).toContain('renew passport (due 2026-12-01)');
  });
});
