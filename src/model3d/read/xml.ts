import { excerpt } from './assemble';

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** `&#160;` or `&#xA0;` as the character it names, or U+FFFD where that is none. */
function numberedCharacter(reference: string): string {
  const code = reference[1] === 'x' ? Number.parseInt(reference.slice(2), 16) : Number(reference.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
}

/** A text's predefined entities, as attributes of a 3MF part have them. */
const withEntities = (text: string): string =>
  text.includes('&') ? text.replace(/&(lt|gt|amp|quot|apos);/g, (_, e) => ENTITIES[e]) : text;

/** The same with numbered characters (`&#8217;`), which documents have in their text and names. */
const decodedText = (text: string): string =>
  text.includes('&')
    ? text.replace(/&(?:(lt|gt|amp|quot|apos)|(#\d+|#x[\da-fA-F]+));/g, (_, entity, reference) =>
        entity ? ENTITIES[entity] : numberedCharacter(reference),
      )
    : text;

/** One start, end or empty-element tag, with its attributes by their written (prefixed) names. */
export interface Tag {
  name: string;
  closing: boolean;
  empty: boolean;
  attributes: Map<string, string>;
}

/**
 * The tags of an XML document in order, each with its attributes (the five predefined entities decoded, nothing
 * else expanded). Text, comments, processing instructions and CDATA are skipped; a DOCTYPE is refused, so no DTD is
 * ever read. Every step moves forward through the text, so it ends on any input. `damaged` words a refusal: it gets
 * what is wrong and returns the reader's error.
 *
 * A reader of documents gives an `onText`: it gets each stretch of text and CDATA before the tag that follows is given.
 * Numbered characters are then decoded too, in text and attributes.
 */
export function* tags(
  xml: string,
  damaged: (detail: string) => Error,
  onText?: (text: string) => void,
): Generator<Tag> {
  const truncated = () => damaged('its XML ends in the middle of a tag, so it is probably truncated');
  const skipTo = (marker: string, from: number) => {
    const end = xml.indexOf(marker, from);
    if (end < 0) throw truncated();
    return end + marker.length;
  };
  const isSpace = (at: number) => {
    const c = xml.charCodeAt(at);
    return c === 32 || c === 10 || c === 13 || c === 9;
  };
  /** `=`, `<`, `>` or `/`, which end an attribute name. */
  const isPunctuation = (c: number) => c === 61 || c === 60 || c === 62 || c === 47;
  let at = 0;
  for (let open = xml.indexOf('<'); open >= 0; open = xml.indexOf('<', at)) {
    if (open > at) onText?.(decodedText(xml.slice(at, open)));
    if (xml.startsWith('<!--', open)) at = skipTo('-->', open + 4);
    else if (xml.startsWith('<?', open)) at = skipTo('?>', open + 2);
    else if (xml.startsWith('<![CDATA[', open)) {
      at = skipTo(']]>', open + 9);
      onText?.(xml.slice(open + 9, at - 3));
    } else if (xml.startsWith('<!', open)) throw damaged('it has a DOCTYPE, which a 3MF model never has');
    else {
      let i = open + 1;
      const closing = xml[i] === '/';
      if (closing) i++;
      const nameStart = i;
      while (i < xml.length && !isSpace(i) && xml[i] !== '>' && xml[i] !== '/') i++;
      const tag: Tag = { name: xml.slice(nameStart, i), closing, empty: false, attributes: new Map() };
      if (!tag.name) throw damaged('its XML has a "<" that starts no tag');
      const malformed = () => damaged(`its XML has a malformed <${excerpt(tag.name)}> tag`);
      for (;;) {
        while (isSpace(i)) i++;
        if (i >= xml.length) throw truncated();
        if (xml[i] === '>' || xml.startsWith('/>', i)) {
          tag.empty = xml[i] === '/';
          i += tag.empty ? 2 : 1;
          break;
        }
        const keyStart = i;
        while (i < xml.length && !isSpace(i) && !isPunctuation(xml.charCodeAt(i))) i++;
        const key = xml.slice(keyStart, i);
        while (isSpace(i)) i++;
        if (!key || xml[i] !== '=') throw malformed();
        i++;
        while (isSpace(i)) i++;
        const quote = xml[i];
        if (quote !== '"' && quote !== "'") throw malformed();
        const close = xml.indexOf(quote, i + 1);
        if (close < 0) throw truncated();
        const value = xml.slice(i + 1, close);
        tag.attributes.set(key, onText ? decodedText(value) : withEntities(value));
        i = close + 1;
      }
      at = i;
      yield tag;
    }
  }
}
