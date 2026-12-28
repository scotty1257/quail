import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Draft, readyMessage, type Sender } from '../src/agent/ready';
import { DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { uprightPhoto } from '../src/util/convertpicture';
import { photoTurn, withMetadataOf } from '../src/util/exif';
import { FakeOpenAI } from './fake-openai';
import { exif, jpegSize, PHOTO, taggedPhoto, withApp1 } from './fake-photo';
import { realTempDir } from './helpers';
import { greyJpeg } from './picture-files';

/**
 * A phone saves a photo with its pixels as the sensor lies and an EXIF tag for how to turn them. A model server reads
 * the pixels alone (llama.cpp's reader gives a tagged photo exactly as it gives the same one untagged), so the model
 * saw such a photo on its side (#484).
 */
const onMac = process.platform === 'darwin';

describe('the EXIF orientation of a photo', () => {
  it('is read in either byte order, and 1 is upright', () => {
    for (let turn = 1; turn <= 8; turn += 1) {
      expect(photoTurn(taggedPhoto(turn))).toBe(turn);
      expect(photoTurn(taggedPhoto(turn, { big: true }))).toBe(turn);
    }
  });

  it('is upright for a photo without one, one that makes no sense, and what is no JPEG', () => {
    const cut = taggedPhoto(6);
    // The directory says it holds more entries than there are bytes for.
    const lying = taggedPhoto(1);
    lying.writeUInt16LE(60_000, 2 + 4 + 6 + 8);
    const upright = [PHOTO, taggedPhoto(0), taggedPhoto(9), lying, Buffer.alloc(0), Buffer.from('GIF89a'), exif(6)];
    for (const bytes of upright) expect(photoTurn(bytes)).toBe(1);
    // Cut anywhere, it is read as far as it goes and never past the end.
    for (let end = 0; end < 100; end += 1) expect([1, 6]).toContain(photoTurn(cut.subarray(0, end)));
  });

  it('is upright in the copy that was turned, which keeps the rest of the metadata as it was', () => {
    const xmp = Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>', 'latin1');
    for (const big of [false, true]) {
      const original = withApp1(withApp1(PHOTO, xmp), exif(6, { big }));
      const before = Buffer.from(original);
      // What encoded the copy wrote metadata of its own, which would be a second answer to the same questions.
      const made = withApp1(PHOTO, exif(3));
      const kept = Buffer.from(withMetadataOf(original, made));
      expect(kept).toEqual(withApp1(withApp1(PHOTO, xmp), exif(1, { big })));
      expect(original).toEqual(before);
    }
  });
});

describe('a photo named by its path', () => {
  const fake = new FakeOpenAI('openai');
  beforeAll(() => fake.start());
  afterAll(() => fake.close());
  beforeEach(() => fake.reset());
  afterEach(() => {
    setProviders(DEFAULT_PROVIDERS);
    vi.unstubAllGlobals();
  });

  /** The picture the model's server gets with a message, sent the way the terminal and `quail -p` send one. */
  async function sentPhoto(photo: Buffer, text: string, sender: Sender): Promise<Buffer> {
    const cwd = realTempDir('turned');
    writeFileSync(join(cwd, 'photo.jpg'), photo);
    const config = { ...structuredClone(DEFAULTS), grounding: 'off' as const, checkpoints: false };
    config.providers = { ...config.providers, fake: { baseUrl: `${fake.base}/v1`, apiKey: 'k' } };
    setProviders(config.providers);
    const session = createSession({ config, mode: 'chat', cwd, model: 'fake/m' });
    fake.script = [{ content: 'A cat.' }];
    const draft: Draft = { text, own: {} };
    const ready = await readyMessage(session, draft, sender, async () => undefined);
    if ('refused' in ready) throw new Error(ready.refused);
    const turn = session.run(ready.text, {
      signal: new AbortController().signal,
      approve: async () => 'no',
      images: ready.images,
    });
    for await (const _ of turn);
    const [, url] = JSON.stringify(fake.requests.at(-1)).match(/data:image\/jpeg;base64,([^"]+)/) ?? [];
    return Buffer.from(url ?? '', 'base64');
  }

  const WAYS: [string, string, Sender][] = [
    ['typed in the terminal', 'look at photo.jpg', { barePaths: true }],
    ['with an @', 'look at @photo.jpg', {}],
  ];

  it.runIf(onMac).each(WAYS)('reaches the model upright (%s)', { timeout: 30_000 }, async (_, text, sender) => {
    const sent = await sentPhoto(taggedPhoto(6), text, sender);
    expect(jpegSize(sent)).toEqual([16, 32]);
    // A server that does read the tag must not turn it again; where it was taken is not quail's to remove.
    expect(sent.includes(exif(1))).toBe(true);
    expect(photoTurn(sent)).toBe(1);
  });

  it.each(WAYS)('goes byte for byte when it is upright already (%s)', { timeout: 30_000 }, async (_, text, sender) => {
    for (const photo of [PHOTO, taggedPhoto(1)]) expect(await sentPhoto(photo, text, sender)).toEqual(photo);
  });

  it.runIf(onMac)('is turned at the 200 megapixels that phones take too', { timeout: 30_000 }, () => {
    const photo = withApp1(greyJpeg(16_320, 12_240), exif(6));
    expect(jpegSize(uprightPhoto(photo))).toEqual([3072, 4096]);
  });

  it('goes as it is where quail has nothing to turn it with', { timeout: 30_000 }, async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    expect(await sentPhoto(taggedPhoto(6), ...(WAYS[0].slice(1) as [string, Sender]))).toEqual(taggedPhoto(6));
  });
});
