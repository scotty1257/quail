import { describe, expect, it } from 'vitest';
import { FINISH_CHECK_MESSAGE } from '../src/agent/finishnudges';
import { isHarnessMessage, toMarkdown } from '../src/attachments';

describe('finish nudge messages', () => {
  it('carry tags that mark them as harness messages', () => {
    expect(FINISH_CHECK_MESSAGE.startsWith('[finish check] ')).toBe(true);
    expect(isHarnessMessage(FINISH_CHECK_MESSAGE)).toBe(true);
    expect(isHarnessMessage('[finish checklist] 1, 2')).toBe(false);
  });

  it('are kept out of exports as your words', () => {
    const md = toMarkdown('t', 'm', [{ role: 'user', content: FINISH_CHECK_MESSAGE }]);
    expect(md).toContain('> ⚙ [finish check] Before you finish');
    expect(md).not.toContain('## You');
  });
});
