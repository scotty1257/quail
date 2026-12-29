import { expect, it } from 'vitest';
import { BrokenXml, walkXml } from '../src/documents/xml';
import { tags } from '../src/model3d/read/xml';

/** What walkXml tells of `xml`, one word or text at a time. */
function told(xml: string, skip?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  walkXml(xml, {
    skip,
    open: (name, a) => out.push(`<${name}${a.get('val') === undefined ? '' : ` ${a.get('val')}`}>`),
    close: (name) => out.push(`</${name}>`),
    text: (text) => out.push(text),
  });
  return out;
}

it('gives the text between tags with its characters decoded, each once', () => {
  expect(told('<?xml version="1.0"?><w:a>x &amp;lt; &#8217;&#xE9;<!-- no --><![CDATA[a &amp; <b>]]></w:a>')).toEqual([
    '<a>',
    'x &lt; ’é',
    'a &amp; <b>',
    '</a>',
  ]);
  expect(told('<a w:val="R&amp;#38;D &#10;"/>')).toEqual(['<a R&#38;D \n>', '</a>']);
  expect(told('<a>&#0;&#x110000;&#99999999999;&unknown;</a>')).toEqual(['<a>', '\ufffd\ufffd\ufffd&unknown;', '</a>']);
});

it('passes over an element with all that is in it, one of the same name too, but reports an empty one', () => {
  const xml = '<a><del/>1<del>2<del>3</del><b/>4</del>5</a>';
  expect(told(xml, new Set(['del']))).toEqual(['<a>', '<del>', '</del>', '1', '5', '</a>']);
});

it('refuses what is cut short, and a DOCTYPE', () => {
  for (const xml of ['<a><b', '<a b="', '<a><!-- ', '<!DOCTYPE a><a/>'])
    expect(() => told(xml), xml).toThrow(BrokenXml);
});

it('leaves the attributes of a 3MF part as they always were', () => {
  const [tag] = tags('<a name="&amp;#38; &#8217;">text</a>', (detail) => new Error(detail));
  expect(tag.attributes.get('name')).toBe('&#38; &#8217;');
});
