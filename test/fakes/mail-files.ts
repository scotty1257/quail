import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FakeMail } from './mail-server';

/*
 * The invented mails of test/fixtures/mail as the fake server takes them. Each is a whole mail in plain text, with at
 * most one level of parts, so that it can be read and changed by hand.
 */

const folder = join(__dirname, '..', 'fixtures', 'mail');

/** The text of a mail or a part, as its headers, folded as they were, and what comes below them. */
function split(text: string): { headers: [string, string][]; body: string } {
  const at = text.indexOf('\n\n');
  const headers = text
    .slice(0, at)
    .split(/\n(?![ \t])/)
    .map((line): [string, string] => [
      line.slice(0, line.indexOf(':')),
      line
        .slice(line.indexOf(':') + 1)
        .trim()
        .replaceAll('\n', '\r\n'),
    ]);
  return { headers, body: text.slice(at + 2) };
}

const isType = ([name]: [string, string]) => name.toLowerCase() === 'content-type';
const typeOf = (headers: [string, string][]) => headers.find(isType)?.[1] ?? 'text/plain';

function partsOf(type: string, body: string): Partial<FakeMail> {
  const boundary = /boundary="([^"]+)"/.exec(type)?.[1];
  if (!boundary) return type.startsWith('text/html') ? { html: body } : { text: body };
  const parts = body
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((part) => split(part.replace(/^\n/, '').replace(/\n$/, '')));
  const of = (kind: string) => parts.find(({ headers }) => typeOf(headers).startsWith(kind))?.body;
  const files = parts.flatMap(({ headers, body }) => {
    const [, kind, name] = /^([^;]+);.*name="([^"]+)"/.exec(typeOf(headers)) ?? [];
    return name ? [{ name, type: kind, bytes: Buffer.from(body) }] : [];
  });
  const status = of('message/delivery-status');
  return {
    ...{ text: of('text/plain'), html: of('text/html'), files },
    ...(status !== undefined && { report: { status, returned: of('text/rfc822-headers') ?? '' } }),
  };
}

/** A mail of test/fixtures/mail, by its name there. One without a Message-ID has an empty one in the fake server. */
export function mailFile(name: string): FakeMail {
  const { headers, body } = split(readFileSync(join(folder, `${name}.eml`), 'utf8'));
  const own = headers.filter((header) => !isType(header));
  const hasId = own.some(([n]) => n === 'Message-ID');
  const at = new Date(own.find(([n]) => n === 'Date')?.[1] ?? '');
  return {
    ...{ from: '', subject: '', at, headers: hasId ? own : [...own, ['Message-ID', '']] },
    ...partsOf(typeOf(headers), body),
  };
}
