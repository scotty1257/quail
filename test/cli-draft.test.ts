import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareMessage } from '../src/agent/ready';
import { commandLineDraft } from '../src/cli/draft';
import type { Rules } from '../src/settings';
import { tempDir } from './helpers';

const noRules: Rules = { allow: [], deny: [], ask: [] };
const SECRET = 'the-private-key-words';

/** What the model would get for a command line's message, in a project holding secret.txt. */
function sent(draft: ReturnType<typeof commandLineDraft>) {
  const cwd = tempDir('project');
  writeFileSync(join(cwd, 'secret.txt'), SECRET);
  return prepareMessage(draft, { cwd, rules: noRules }, {});
}

describe('commandLineDraft', () => {
  it("reads the owner's typed prompt for mentions", () => {
    expect(sent(commandLineDraft({ typed: 'summarise @secret.txt' })).text).toContain(SECRET);
  });

  it('sends piped input after the typed prompt and never reads it, now or on a retry', () => {
    const got = sent(commandLineDraft({ typed: 'summarise', piped: 'see @secret.txt' }));
    expect(got.text).toBe('summarise\n\n<input>\nsee @secret.txt\n</input>');
    expect(got.unread).toEqual(['secret.txt']);
    expect(got.ownWords).toBe(got.text);
  });

  it('sends piped input alone as text nothing is read from', () => {
    const got = sent(commandLineDraft({ typed: '', piped: 'see @secret.txt\n' }));
    expect(got).toEqual({ text: 'see @secret.txt' });
  });

  it("reads nothing in quail today's briefing, which carries mail and calendar text", () => {
    const got = sent(commandLineDraft({ typed: '', briefing: 'Calendar today:\n- review @secret.txt' }));
    expect(got).toEqual({ text: 'Calendar today:\n- review @secret.txt' });
  });
});
