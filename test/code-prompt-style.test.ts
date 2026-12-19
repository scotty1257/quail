import { realpathSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { createSession, promptStyle } from '../src/modes';
import { tempDir } from './helpers';

const LOCAL = 'local/ornith-35b-gguf';
const HOSTED = 'openrouter/anthropic/claude-sonnet-5.5';

const READ_THE_ERROR =
  'When a test or command fails, read the first error and the code at the line it names before you run anything else.';
const READ_THE_FILE =
  'Long output is saved to a file named in the result. Read that file instead of running the command again with other filters.';

function config(style?: Config['prompts']['style']): Config {
  const c = { ...structuredClone(DEFAULTS), checkpoints: false };
  if (style) c.prompts = { style };
  return c;
}

/** A code session on `model` in an empty temp project. */
function session(model: string, c = config()) {
  return createSession({ config: c, mode: 'code', cwd: realpathSync(tempDir('style')), model });
}

/** The system prompt the session would freeze now (built without freezing it). */
const systemOf = (s: ReturnType<typeof session>) => s.contextSnapshot().system;

describe('promptStyle', () => {
  it('a local model gets the checklist', () => {
    expect(promptStyle(config(), LOCAL)).toBe('checklist');
    expect(promptStyle(config(), 'qwen3:8b')).toBe('checklist');
  });

  it('a hosted model gets the prose rules', () => {
    expect(promptStyle(config(), HOSTED)).toBe('prose');
  });

  it('prompts.style overrides auto', () => {
    expect(promptStyle(config('prose'), LOCAL)).toBe('prose');
    expect(promptStyle(config('checklist'), HOSTED)).toBe('checklist');
  });
});

describe('code-mode prompt by model class', () => {
  it('a local model gets the numbered checklist', () => {
    const p = systemOf(session(LOCAL));
    expect(p).toContain('## How to work\n1. Read the code before you change it.');
    expect(p).toContain('9. For a task with several separate parts, write a plan with the plan tool first.');
    expect(p).not.toContain('3 or more steps');
  });

  it('a hosted model gets the prose rules', () => {
    const p = systemOf(session(HOSTED));
    expect(p).toContain('## How to work');
    expect(p).not.toMatch(/^1\. Read the code/m);
    expect(p).toMatch(/edit_file/);
    expect(p).toMatch(/old_string/);
    expect(p).toMatch(/write_file/);
    expect(p).toMatch(/placeholder/);
    expect(p).toMatch(/fix the code, not the tests/i);
    expect(p).toMatch(/Never ask the user to paste an API key, password or token/);
    expect(p).toMatch(/process\.env\.NVIDIA_API_KEY/);
    expect(p).toContain('Never use emojis.');
  });

  it('prompts.style overrides the model class', () => {
    expect(systemOf(session(HOSTED, config('checklist')))).toContain('1. Read the code before you change it.');
    expect(systemOf(session(LOCAL, config('prose')))).not.toContain('1. Read the code before you change it.');
  });

  it('both styles carry the two debugging rules and the worked edit_file call', () => {
    const example = '{"path": "src/math.js", "old_string": "  return a - b;", "new_string": "  return a + b;"}';
    for (const p of [systemOf(session(LOCAL)), systemOf(session(HOSTED))]) {
      expect(p).toContain(READ_THE_ERROR);
      expect(p).toContain(READ_THE_FILE);
      expect(p).toContain(example);
    }
  });

  // /model (or an escalation) mid-conversation must not change the conversation's system prompt: the whole cached
  // prefix would be re-read on the next request.
  it('the style is chosen once per conversation', () => {
    const s = session(LOCAL);
    const before = systemOf(s);
    s.model = HOSTED;
    expect(systemOf(s)).toBe(before);
  });

  it('a new conversation picks the style again from the current model', () => {
    const s = session(LOCAL);
    const before = systemOf(s);
    s.model = HOSTED;
    s.clear();
    expect(systemOf(s)).not.toBe(before);
    expect(systemOf(s)).not.toContain('1. Read the code before you change it.');
  });
});
