import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/apple', () => ({
  todaysEvents: async () => ['9:00:00 AM — Standup', '2:00:00 PM — Dentist'],
  listReminders: async () => ['Call mom | Thursday, November 19, 2026 at 5:00:00 PM'],
}));

describe('today briefing', () => {
  it('gathers calendar, reminders and todos into the prompt', async () => {
    process.env.QUAIL_DB = join(mkdtempSync(join(tmpdir(), 'today-')), 't.db');
    const store = await import('../src/store/db');
    store.addTodo('renew passport', '2026-12-01');
    const { briefingPrompt } = await import('../src/today');
    const { DEFAULTS } = await import('../src/config');
    const p = await briefingPrompt({ ...DEFAULTS, location: '' });
    expect(p).toContain('Dentist');
    expect(p).toContain('Call mom');
    expect(p).toContain('renew passport (due 2026-12-01)');
    expect(p).toContain("Don't invent events");
  });
});
