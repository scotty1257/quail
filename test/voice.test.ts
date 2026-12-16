import { describe, expect, it } from 'vitest';
import { speakable } from '../src/voice';

describe('speakable', () => {
  it('drops code and markup, keeps the words', () => {
    const md =
      '## Result\n\nRun **npm test** and see [the docs](https://x.y).\n\n```ts\nconst a = 1;\n```\n\n- first\n- `second`\n\nSee https://example.com';
    const t = speakable(md);
    expect(t).toContain('Result');
    expect(t).toContain('Run npm test and see the docs.');
    expect(t).toContain('(code omitted)');
    expect(t).not.toContain('const a');
    expect(t).toContain('first\nsecond');
    expect(t).toContain('See a link');
    expect(t).not.toMatch(/[*#`]/);
  });
  it('keeps underscores inside words and spaced asterisks, and still unwraps emphasis', () => {
    expect(speakable('Use `read_file` then `write_file`.')).toContain('read_file then write_file');
    expect(speakable('That is 2 * 3 * 4.')).toContain('2 * 3 * 4');
    expect(speakable('**bold** *italic* _italic_ ~~struck~~ __strong__')).toBe('bold italic italic struck strong');
  });
  it('cuts long answers at a sentence', () => {
    const t = speakable('Sentence one is here. '.repeat(200), 300);
    expect(t.length).toBeLessThan(340);
    expect(t).toMatch(/here\. … The rest is on screen\.$/);
  });
});

import { notificationScript } from '../src/voice';

describe('notificationScript', () => {
  it('quotes safely for AppleScript and keeps it to one line', () => {
    const [, script] = notificationScript('quail', 'Done in 45s', 'He said "hi"\nback\\slash');
    expect(script).toBe(
      'display notification "He said \\"hi\\" back\\\\slash" with title "quail" subtitle "Done in 45s"',
    );
  });
});
