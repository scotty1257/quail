import { Lexer, type Tokens } from 'marked';
import { describe, expect, it } from 'vitest';
import { FLOWCHART_MAX, flowchartSource } from '../src/util/flowchart';

const source = (markdown: string) => flowchartSource(new Lexer().lex(markdown)[0] as Tokens.Code);
const fenced = (chart: string, label = 'mermaid') => `\`\`\`${label}\n${chart}\n\`\`\``;

describe('flowchartSource', () => {
  it('reads a closed flowchart, whatever comes after its fence', () => {
    expect(source(fenced('flowchart TD\n  A --> B'))).toBe('flowchart TD\n  A --> B');
    expect(source(`${fenced('graph LR\n  A --> B')}\n\nand more`)).toBe('graph LR\n  A --> B');
    expect(source('~~~~Mermaid title\ngraph\n~~~~~')).toBe('graph');
  });

  it('leaves a block that is still streaming in as code', () => {
    const whole = fenced('flowchart TD\n  A --> B');
    for (let end = 1; end < whole.length; end++)
      expect(source(whole.slice(0, end)), whole.slice(0, end)).toBeUndefined();
    expect(source('````mermaid\nflowchart TD\n  A --> B\n```')).toBeUndefined();
  });

  it('leaves other languages and other diagrams as code', () => {
    expect(source(fenced('flowchart TD\n  A --> B', 'text'))).toBeUndefined();
    expect(source(fenced('flowchart TD\n  A --> B', ''))).toBeUndefined();
    expect(source(fenced('sequenceDiagram\n  A->>B: graph'))).toBeUndefined();
    expect(source(fenced('graphical'))).toBeUndefined();
    expect(source(fenced(''))).toBeUndefined();
    expect(source('    flowchart TD')).toBeUndefined();
  });

  it('looks past front matter, directives and comments', () => {
    for (const above of [
      '---\ntitle: T\n---',
      '%%{init: {"theme": "dark"}}%%',
      '%% a note',
      '\n---\ntitle: T\n---\n%% x\n',
    ])
      expect(source(fenced(`${above}\nflowchart TD\n  A --> B`)), above).toContain('A --> B');
    expect(source(fenced('---\ntitle: flowchart\n---\npie\n  "a": 1'))).toBeUndefined();
  });

  it('leaves a very long chart as code', () => {
    expect(source(fenced(`flowchart TD\n%% ${'x'.repeat(FLOWCHART_MAX)}`))).toBeUndefined();
  });

  it('reads a chart full of openings without going back over them', () => {
    const began = performance.now();
    source(fenced(`---\n${'%%{ '.repeat(4000)}`));
    source(fenced('%%\n'.repeat(6000)));
    expect(performance.now() - began).toBeLessThan(500);
  });
});
