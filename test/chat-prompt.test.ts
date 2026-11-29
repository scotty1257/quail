import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { tempDir } from './helpers';

/** The chat-mode system prompt. */
const chatPrompt = () =>
  createSession({ config: structuredClone(DEFAULTS), mode: 'chat', cwd: tempDir('chat'), model: 'small' }).system()
    .content;

describe('chat-mode system prompt', () => {
  // A model asked to build a Vite page read ~/.zshrc and then asked the user to paste their NVIDIA API key.
  it('never asks for a secret or reads shell startup files for one', () => {
    const p = chatPrompt();
    expect(p).toMatch(/Never ask the user to paste an API key, password or token/);
    expect(p).toMatch(/shell startup files/);
    expect(p).toMatch(/process\.env\.NVIDIA_API_KEY/);
  });

  it('sends requests to build or change code to /code instead of handing out setup steps', () => {
    const p = chatPrompt();
    // "No file-editing tools", not "can't change files": run_command is listed right above.
    expect(p).toMatch(/Chat has no file-editing tools/);
    expect(p).not.toMatch(/can't change files/);
    expect(p).toMatch(/type \/code to switch this conversation to code mode/);
  });

  it('tells the memory tool not to save technical details of the work', () => {
    const line = chatPrompt()
      .split('\n')
      .find((l) => l.startsWith('- memory:'));
    expect(line).toMatch(/code, files, bugs, tools, configuration or where keys are kept/);
  });
});
