import { describe, expect, it } from 'vitest';
import { addedContextBlocks, allotCells, contextGrid, systemPromptParts } from '../src/telemetry/contextparts';

describe('allotCells', () => {
  it('gives each category cells by its share of the total, summing to the grid size', () => {
    expect(allotCells([10, 30, 60], 100)).toEqual([10, 30, 60]);
    const cells = allotCells([1, 1, 1], 100);
    expect(cells.reduce((a, b) => a + b, 0)).toBe(100);
    expect(cells.sort()).toEqual([33, 33, 34]);
  });
  it('shows a small but nonzero category as one cell, and an empty one as none', () => {
    const cells = allotCells([1, 0, 999], 100);
    expect(cells).toEqual([1, 0, 99]);
  });
  it('allots nothing when there is nothing to show', () => {
    expect(allotCells([0, 0], 100)).toEqual([0, 0]);
  });
});

describe('contextGrid', () => {
  it('lays the cells out row by row, one glyph per category', () => {
    const rows = contextGrid(
      [
        { glyph: '█', tokens: 25 },
        { glyph: '·', tokens: 75 },
      ],
      { columns: 10, rows: 10 },
    );
    expect(rows).toHaveLength(10);
    expect(rows[0]).toBe('█ █ █ █ █ █ █ █ █ █');
    expect(rows[2]).toBe('█ █ █ █ █ · · · · ·');
    expect(rows[9]).toBe('· · · · · · · · · ·');
    expect(rows.join('').replace(/ /g, '')).toHaveLength(100);
  });
});

describe('systemPromptParts', () => {
  it('splits on ## headings, calling the text before the first one Instructions', () => {
    const parts = systemPromptParts('You are quail.\n\n## Tools\nUse them.\n\n## How to work\nCarefully.');
    expect(parts.map((p) => p.name)).toEqual(['Instructions', 'Tools', 'How to work']);
    expect(parts[1].text).toBe('## Tools\nUse them.\n\n');
    expect(parts.map((p) => p.text).join('')).toBe(
      'You are quail.\n\n## Tools\nUse them.\n\n## How to work\nCarefully.',
    );
  });
  it('does not split on a heading inside a code fence', () => {
    const parts = systemPromptParts('Intro\n```\n## not a heading\n```\n## Real\nx');
    expect(parts.map((p) => p.name)).toEqual(['Instructions', 'Real']);
  });
  it('leaves out an empty preamble and shortens a long heading', () => {
    const parts = systemPromptParts(
      '## Repo map (definitions with their signatures, most-used files first; line: signature)\nx',
    );
    expect(parts).toHaveLength(1);
    expect(parts[0].name.length).toBeLessThanOrEqual(40);
    expect(parts[0].name.startsWith('Repo map')).toBe(true);
  });
});

describe('addedContextBlocks', () => {
  it('finds the tagged blocks quail adds, by tag name', () => {
    const msg =
      '<project_files>\na.ts\n</project_files>\n\n<context>\nCurrent time: now\n</context>\n\n<git_status>\nM a.ts\n</git_status>\n\nfix it\n\n<reminder>\nbe brief\n</reminder>';
    expect(addedContextBlocks(msg).map((b) => b.tag)).toEqual(['project_files', 'context', 'git_status', 'reminder']);
    expect(addedContextBlocks(msg)[1].text).toBe('<context>\nCurrent time: now\n</context>');
  });
  it('reads tags with attributes and leaves the compaction summary to its own row', () => {
    const msg =
      '<conversation_summary>\nearlier\n</conversation_summary>\n\n<web_results query="x">\nhit\n</web_results>\nsee above';
    expect(addedContextBlocks(msg).map((b) => b.tag)).toEqual(['web_results']);
  });
  it('finds nothing in plain text', () => {
    expect(addedContextBlocks('just a question about <b>bold</b> text')).toEqual([]);
  });
});
