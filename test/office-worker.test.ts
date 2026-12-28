import { describe, expect, it } from 'vitest';
import { DocumentError } from '../src/documents';
import { openOffice } from '../src/documents/openoffice';
import { docx, para } from './office-files';

const never = () => new AbortController().signal;

describe('the thread that reads Office files', { timeout: 60_000 }, () => {
  const NAME = 'f.docx';
  const large = docx(Array.from({ length: 60_000 }, (_, i) => para(`Paragraph ${i}`)).join(''));

  it('leaves quail free to do other things', async () => {
    let turns = 0;
    const count = setInterval(() => turns++, 1);
    const read = await openOffice(large, NAME, never());
    clearInterval(count);
    expect(read?.lines).toHaveLength(60_000);
    expect(turns).toBeGreaterThan(10);
  });

  it('ends when its time is up', async () => {
    await expect(openOffice(large, NAME, never(), { timeoutMs: 1 })).rejects.toThrow(
      new DocumentError(
        'f.docx is too complicated to read: quail stopped after 0 seconds. Ask the user for the part of it that matters, in a file of its own.',
      ),
    );
  });

  it('ends when it uses too much memory, and takes nothing with it', async () => {
    const styles = Array.from(
      { length: 200_000 },
      (_, i) => `<w:style w:styleId="s${i}"><w:name w:val="n"/></w:style>`,
    );
    const greedy = docx(para('x'), { styles: styles.join('') });
    await expect(openOffice(greedy, NAME, never(), { memoryMb: 24 })).rejects.toThrow(
      'f.docx is too complicated to read: it takes more memory than quail gives a document. Ask the user for the part of it that matters, in a file of its own.',
    );
    expect((await openOffice(docx(para('hello')), NAME, never()))?.lines).toEqual(['hello']);
  });

  it('ends with the turn', async () => {
    const stop = new AbortController();
    const reading = openOffice(large, NAME, stop.signal);
    stop.abort();
    await expect(reading).rejects.toThrow(/abort/i);
    await expect(openOffice(large, NAME, stop.signal)).rejects.toThrow(/abort/i);
  });
});
