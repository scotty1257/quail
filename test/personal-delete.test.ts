import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../src/tools/registry';

// The store opens its database on first use and config.ts reads QUAIL_DATA_DIR at import, so both are stubbed
// before the modules are imported.
const data = mkdtempSync(join(tmpdir(), 'quail-personal-'));
vi.stubEnv('QUAIL_DATA_DIR', data);
vi.stubEnv('QUAIL_CONFIG_DIR', join(data, 'config'));
vi.stubEnv('QUAIL_DB', join(data, 'quail.db'));

const { approvalFor } = await import('../src/agent/session');
const { DEFAULTS } = await import('../src/config');
const store = await import('../src/store/db');
const { memoryTool, notesTool, todosTool } = await import('../src/tools/personal');

const ctx = { cwd: data, config: structuredClone(DEFAULTS), signal: new AbortController().signal };
const decide = (tool: Parameters<typeof approvalFor>[0], args: object) =>
  approvalFor(tool, args as Record<string, unknown>, 'safe', {
    rules: { allow: [tool.name], deny: [], ask: [] },
    cwd: data,
    ctx: ctx as never,
    auto: true,
    allowed: new Set([tool.name]),
  });

let memory: number;
let note: number;
let todo: number;
beforeAll(() => {
  memory = store.addMemory('prefers tea over coffee');
  note = store.addNote('the wifi password is on the fridge');
  todo = store.addTodo('renew passport', '2026-12-01');
});

describe('a todo due date', () => {
  it('is refused unless it is a real YYYY-MM-DD date, so the list can sort and compare it', async () => {
    const before = store.listTodos().length;
    for (const due of ['tomorrow', 'Dec 8', '2026-02-30', '2026-12-08 15:00']) {
      const r = (await todosTool.run({ action: 'add', text: 'pay rent', due }, ctx as never)) as ToolResult;
      expect(r.isError, due).toBe(true);
      expect(r.output).toMatch(/YYYY-MM-DD/);
    }
    expect(store.listTodos().length).toBe(before);
    const ok = (await todosTool.run(
      { action: 'add', text: 'pay rent', due: ' 2026-12-08 ' },
      ctx as never,
    )) as ToolResult;
    expect(ok.isError).toBeFalsy();
    expect(store.listTodos().some((t) => t.due === '2026-12-08')).toBe(true);
  });
});

describe('deleting personal data', () => {
  it('asks before deleting a memory, naming it, even in auto mode under an allow rule', () => {
    expect(decide(memoryTool, { action: 'delete', id: memory })).toEqual({
      ask: true,
      reason: 'delete the memory "prefers tea over coffee"',
    });
  });

  it('asks before deleting a note, naming it', () => {
    expect(decide(notesTool, { action: 'delete', id: note })).toEqual({
      ask: true,
      reason: 'delete the note "the wifi password is on the fridge"',
    });
  });

  it('asks before deleting a todo, naming it', () => {
    expect(decide(todosTool, { action: 'delete', id: todo })).toEqual({
      ask: true,
      reason: 'delete the todo "renew passport"',
    });
  });

  it('still asks when the id is unknown, naming the id', () => {
    expect(decide(memoryTool, { action: 'delete', id: 9999 })).toEqual({ ask: true, reason: 'delete memory #9999' });
  });

  it('shortens a long item in the reason', () => {
    const id = store.addNote(`${'word '.repeat(40)}end`);
    const r = decide(notesTool, { action: 'delete', id });
    expect(r.ask).toBe(true);
    expect(r.reason?.length).toBeLessThan(100);
    expect(r.reason).toMatch(/…"$/);
  });

  it("doesn't ask to add, search, list or complete", () => {
    expect(decide(memoryTool, { action: 'save', text: 'x' })).toEqual({ ask: false });
    expect(decide(memoryTool, { action: 'search', text: 'tea' })).toEqual({ ask: false });
    expect(decide(notesTool, { action: 'add', text: 'x' })).toEqual({ ask: false });
    expect(decide(notesTool, { action: 'search' })).toEqual({ ask: false });
    expect(decide(todosTool, { action: 'add', text: 'x' })).toEqual({ ask: false });
    expect(decide(todosTool, { action: 'list' })).toEqual({ ask: false });
    expect(decide(todosTool, { action: 'done', id: todo })).toEqual({ ask: false });
  });
});

describe('the memory tool', () => {
  it('refuses to save what looks like a secret, so it never reaches memory or the cloud', async () => {
    const before = store.allMemories(500).length;
    const r = (await memoryTool.run(
      { action: 'save', text: 'My GitHub token is ghp_abcdefghijklmnopqrstuvwxyz0123456789' },
      ctx as never,
    )) as ToolResult;
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/where it is kept/);
    expect(store.allMemories(500).length).toBe(before);
  });
});
