import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { apiDocsTool } from '../src/tools/code';
import { tempDir, toolCtx } from './helpers';

const DOCS = [
  ['IDoc1.Save', 'Saves the document.'],
  ['IDoc1.Close', 'Closes the document.'],
  ['IDoc1.OpenPart', 'Opens a part.'],
  ['IDoc2.Save', 'Saves the drawing.'],
  ['Cad.Views.IView.Zoom', 'Zooms the view.'],
  ['Cad.Panes.IPane.Zoom', 'Zooms the pane.'],
  ['List.Add', 'Adds an item.'],
];

const cwd = tempDir('api-docs');
const file = join(cwd, 'api.md');
writeFileSync(file, DOCS.map(([name, text]) => `## ${name}\n${text}\n`).join('\n'));
const ctx = toolCtx(cwd, { ...structuredClone(DEFAULTS), apiDocs: { paths: [file], auto: false } });
const ask = async (query: string) => {
  const r = await apiDocsTool.run({ query }, ctx);
  return typeof r === 'string' ? { output: r } : r;
};

describe('api_docs on a name the docs do not have', () => {
  it('says so before the members other types have by that name', async () => {
    const r = await ask('IFoo.Save(string, int)');
    expect(r.output).toBe(
      [
        'The API docs have no "IFoo.Save". Other types have a member named "Save":',
        '### IDoc1.Save\nSaves the document.',
        '### IDoc2.Save\nSaves the drawing.',
      ].join('\n\n'),
    );
    expect(r.summary).toBe('no exact match');
  });

  it('lists the closest members of a type it does have', async () => {
    const r = await ask('IDoc1.Open');
    expect(r.output).toMatch(
      /^The API docs have no "IDoc1\.Open"\. Closest documented members of IDoc1:\n- .*(Close|Save|OpenPart)/,
    );
    expect(r.output).toContain('- IDoc1.OpenPart — Opens a part.');
    expect(r.output).not.toContain('IDoc2');
  });

  it('puts the closest members of the type itself before a member of that name on another', async () => {
    expect((await ask('List.Save')).output).toBe(
      [
        'The API docs have no "List.Save". Closest documented members of List:\n- List.Add — Adds an item.',
        'Other types have a member named "Save":',
        '### IDoc1.Save\nSaves the document.',
        '### IDoc2.Save\nSaves the drawing.',
      ].join('\n\n'),
    );
  });

  it('says so before entries that only resemble a single name', async () => {
    expect((await ask('OpenPart9')).output).toMatch(
      /^Nothing in the API docs is named "OpenPart9"\. Closest entries:\n\n### IDoc1\.OpenPart\n/,
    );
  });
});

describe('api_docs on what the docs have', () => {
  it.each([
    ['IDoc1.Save', ['IDoc1.Save']],
    ['idoc1.save()', ['IDoc1.Save']],
    ['Save', ['IDoc1.Save', 'IDoc2.Save']],
    ['IPane.Zoom', ['IPane.Zoom']],
    ['Cad.Panes.IPane.Zoom', ['IPane.Zoom']],
    ['opens a part', ['IDoc1.OpenPart']],
    ['List<string>.Add', ['List.Add']],
    ['List<Dictionary<string, int>>.Add(x)', ['List.Add']],
    ['IDoc1::OpenPart', ['IDoc1.OpenPart']],
    ['IDoc1->OpenPart', ['IDoc1.OpenPart']],
    ['IDoc1#OpenPart', ['IDoc1.OpenPart']],
    ['M:IDoc1.OpenPart', ['IDoc1.OpenPart']],
    ['M:Cad.Panes.IPane.Zoom(System.Int32)', ['IPane.Zoom']],
    ['IDoc1.OpenPart.', ['IDoc1.OpenPart']],
    ['zooms', ['IView.Zoom', 'IPane.Zoom']],
  ])('%s gets the entries alone', async (query, names) => {
    const { output, summary } = await ask(query);
    expect(output).toMatch(/^### /);
    for (const name of names) expect(output).toContain(`${name}\n`);
    if (query !== 'opens a part') expect(output.match(/^### /gm)).toHaveLength(names.length);
    expect(summary).toMatch(/result/);
  });

  it.each(['IDoc1', 'Cad.Interop.IDoc1', 'IDoc1<T>', 'IDoc1;', 'T:IDoc1'])(
    '%s lists the members of the type',
    async (query) => {
      const { output } = await ask(query);
      expect(output).toMatch(/^Members of IDoc1 \(3\):\n- IDoc1\.Save — Saves the document\./);
    },
  );

  it('names the closest members of a type written with its arguments', async () => {
    expect((await ask('List<string>.Ad')).output).toMatch(
      /^The API docs have no "List\.Ad"\. Closest documented members of List:\n- List\.Add/,
    );
  });
});
