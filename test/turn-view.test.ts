import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { traitsFor } from '../src/tools/registry';
import { busyDetail, clock, noticeTone, spinnerLabel, thinkingTail, toolRisk } from '../src/ui/turn';
import { lastLine } from '../src/util/text';
// The built-in tools register their traits as their modules load; these tests name them only.
import '../src/modes';

describe('spinnerLabel', () => {
  it('names the phase', () => {
    expect(spinnerLabel('thinking', 'Pecking')).toBe('Thinking');
    expect(spinnerLabel('tool', 'Pecking')).toBe('Working');
    expect(spinnerLabel('streaming', 'Pecking')).toBe('Writing');
    expect(spinnerLabel('compacting', 'Pecking')).toBe('Summarizing earlier conversation');
    expect(spinnerLabel('rewinding', 'Pecking')).toBe('Putting the files back');
    expect(spinnerLabel('drawing', 'Pecking')).toBe('Drawing');
    expect(spinnerLabel('drawing', 'Pecking', 'Drawing, step 3 of 8')).toBe('Drawing, step 3 of 8');
    expect(spinnerLabel('asking', 'Pecking')).toBe('Reading what you want to hear of');
    expect(spinnerLabel('remembering', 'Pecking')).toBe('Looking for things worth remembering');
  });
  it("shows the turn's verb while the prompt is read, never a token count", () => {
    expect(spinnerLabel('waiting', 'Pecking')).toBe('Pecking');
  });
});

describe('busyDetail', () => {
  it('shows time, tokens, tools and how to stop', () => {
    expect(busyDetail(5, { tokens: 0, tools: 0 }, 'waiting')).toBe('5s · esc to interrupt');
    expect(busyDetail(65, { tokens: 1234, tools: 2 }, 'streaming')).toBe(
      '1m 05s · ↓ 1.2k tokens · 2 tools · esc to interrupt',
    );
    expect(busyDetail(1, { tokens: 40, tools: 1 }, 'remembering')).toBe('1s · ↓ 40 tokens · 1 tool · ctrl+c to skip');
    expect(busyDetail(1, { tokens: 0, tools: 0 }, 'rewinding')).toBe('1s');
  });
  it('formats the clock', () => {
    expect(clock(59)).toBe('59s');
    expect(clock(600)).toBe('10m 00s');
  });
});

describe('thinkingTail', () => {
  it('keeps the last three non-empty lines, cut to the width', () => {
    expect(thinkingTail('a\n\nb\nc\nd\n', 80)).toBe('b\nc\nd');
    expect(thinkingTail('x'.repeat(50), 20)).toHaveLength(16);
  });
});

describe('toolRisk', () => {
  const tools = [
    { name: 'read_file', risk: 'safe' },
    { name: 'edit_file', risk: () => 'write', traits: traitsFor({}) },
  ] as unknown as Session['tools'];
  it('uses a fixed risk as declared', () => {
    expect(toolRisk(tools, 'read_file', false)).toBe('safe');
  });
  it('shows argument-dependent tools as exec while running and safe when done', () => {
    expect(toolRisk(tools, 'edit_file', false)).toBe('exec');
    expect(toolRisk(tools, 'edit_file', true)).toBe('safe');
  });
  it('keeps run_command exec and the web tools network', () => {
    expect(toolRisk(tools, 'run_command', true)).toBe('exec');
    expect(toolRisk(tools, 'web_search', false)).toBe('network');
    expect(toolRisk(tools, 'fetch_url', true)).toBe('network');
  });
});

describe('lastLine', () => {
  it('takes the last non-empty output line without colour codes', () => {
    expect(lastLine('one\r\n\x1b[32mtwo\x1b[0m  \n\n')).toBe('two');
    expect(lastLine('\n\n')).toBeUndefined();
  });
});

describe('noticeTone', () => {
  it('draws a notice about a routine step as information, and any other as a warning', () => {
    expect(noticeTone({ tone: 'info' })).toBe('info');
    expect(noticeTone({ tone: 'accent' })).toBe('accent');
    expect(noticeTone({ tone: 'ok' })).toBe('ok');
    expect(noticeTone({ tone: 'error' })).toBe('error');
    expect(noticeTone({})).toBe('warn');
  });
});
