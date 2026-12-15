import { realpathSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULTS, MODES } from '../src/config';
import { createSession } from '../src/modes';
import { tempDir } from './helpers';

describe('system prompt', () => {
  it.each(MODES)('tells the model not to use emojis in %s mode', (mode) => {
    const cwd = realpathSync(tempDir('no-emojis'));
    const config = { ...structuredClone(DEFAULTS), checkpoints: false };
    const s = createSession({ config, mode, cwd, model: 'small', skills: false });
    expect(s.system().content).toContain('Never use emojis.');
  });
});
