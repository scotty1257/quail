import { tags } from '../model3d/read/xml';

/** An element's attributes, by their names without a prefix. */
export interface Attributes {
  /** The attribute called `key`, with a prefix or without: `w:val` and `val` alike. */
  get(key: string): string | undefined;
  /** The relationship an element names in its `r:id`, which other elements have an `id` of their own beside. */
  relation(): string | undefined;
}

/** What a reader does with the parts of an XML document as they come. */
export interface Handlers {
  /** An element starts. `name` is without its prefix, which every program is free to choose. */
  open?(name: string, attributes: Attributes): void;
  /** It ends; also called for an empty one (`<w:tab/>`), right after `open`. */
  close?(name: string): void;
  /** A stretch of text inside the element opened last, or after one that was closed. */
  text?(text: string): void;
  /** Elements that are passed over with all that is in them. */
  skip?: ReadonlySet<string>;
  /** Asked before each element: true ends the reading. */
  isDone?(): boolean;
}

/** The XML of a part isn't XML. Whoever reads the document says so in the words that fit it. */
export class BrokenXml extends Error {}

const withoutPrefix = (name: string) => name.slice(name.indexOf(':') + 1);

function attributesOf(written: ReadonlyMap<string, string>): Attributes {
  const prefixed = (key: string) => [...written].find(([name]) => name.endsWith(`:${key}`))?.[1];
  return {
    get: (key) => written.get(key) ?? prefixed(key),
    relation: () => prefixed('id'),
  };
}

/** Goes through `xml` from start to end. Throws BrokenXml when it isn't XML, or has a DOCTYPE. */
export function walkXml(xml: string, on: Handlers): void {
  let skipped = 0; // how deep inside an element that is passed over
  const onText = (text: string) => {
    if (!skipped) on.text?.(text);
  };
  for (const tag of tags(xml, (detail) => new BrokenXml(detail), onText)) {
    if (on.isDone?.()) return;
    const name = withoutPrefix(tag.name);
    if (skipped || (!tag.empty && !tag.closing && on.skip?.has(name))) {
      if (!tag.empty) skipped += tag.closing ? -1 : 1;
      continue;
    }
    if (!tag.closing) on.open?.(name, attributesOf(tag.attributes));
    if (tag.closing || tag.empty) on.close?.(name);
  }
}

/** Whether an on/off value is on: `<w:b/>` and `val="1"` are, `val="0"` and `val="false"` aren't. */
export const isOn = (value: string | undefined): boolean =>
  value !== undefined && !['0', 'false', 'off'].includes(value);
