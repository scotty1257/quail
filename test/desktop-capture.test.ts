import { describe, expect, it } from 'vitest';
import {
  type CapturerDeps,
  type ClipboardDeps,
  type ClipboardItemLike,
  type ClipboardLike,
  copiedFilePaths,
  type ImageLike,
  MAX_CLIPBOARD_FILE_BYTES,
  MAX_CLIPBOARD_FILES,
  rawFormat,
  readClipboardImages,
  SCREEN_RECORDING_ERROR,
  ScreenCapture,
  type SourceLike,
  screenshotName,
} from '../electron/capture';

/** An image as nativeImage gives one: empty, or PNG bytes that name what it was made from. */
const image = (label = ''): ImageLike & { toDataURL(): string } => ({
  isEmpty: () => label === '',
  toPNG: () => new TextEncoder().encode(label),
  toDataURL: () => (label ? `data:image/png;base64,${label}` : 'data:image/png;base64,'),
});

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** The plist macOS keeps under NSFilenamesPboardType for files copied in Finder. */
const filenames = (...paths: string[]) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<array>',
    ...paths.map((p) => `\t<string>${p}</string>`),
    '</array>',
    '</plist>',
  ].join('\n');

describe('copiedFilePaths', () => {
  it('reads every file copied in Finder from the NSFilenamesPboardType list, in order', () => {
    const list = filenames('/Users/me/Desktop/a.png', '/Users/me/Pictures/b photo.HEIC');
    expect(copiedFilePaths({ filenames: [list], urls: [] })).toEqual([
      '/Users/me/Desktop/a.png',
      '/Users/me/Pictures/b photo.HEIC',
    ]);
  });

  it("decodes the plist's escapes", () => {
    const list = filenames('/Users/me/Tom &amp; Jerry &lt;1&gt;.png', '/Users/me/&#233;t&#xE9;.png');
    expect(copiedFilePaths({ filenames: [list], urls: [] })).toEqual([
      '/Users/me/Tom & Jerry <1>.png',
      '/Users/me/été.png',
    ]);
  });

  it("reads each item's file URL too, and a URI list, after the list", () => {
    expect(
      copiedFilePaths({
        filenames: [filenames('/Users/me/a.png')],
        urls: ['file:///Users/me/My%20Shots/b.png', 'file://localhost/Users/me/c.png\0', '# comment\r\nfile:///d.png'],
      }),
    ).toEqual(['/Users/me/a.png', '/Users/me/My Shots/b.png', '/Users/me/c.png', '/d.png']);
  });

  it('reads no path from another host, another scheme, a relative path or nonsense', () => {
    for (const url of ['file://server/Users/me/a.png', 'https://example.com/a.png', 'not a url', ''])
      expect(copiedFilePaths({ filenames: [], urls: [url] }), url).toEqual([]);
    expect(copiedFilePaths({ filenames: [filenames('relative/a.png', '')], urls: [] })).toEqual([]);
    expect(copiedFilePaths({ filenames: ['bplist00 binary'], urls: [] })).toEqual([]);
  });

  it('lists a file once', () => {
    expect(copiedFilePaths({ filenames: [filenames('/a.png', '/a.png', '/b.png')], urls: ['file:///a.png'] })).toEqual([
      '/a.png',
      '/b.png',
    ]);
  });
});

/** One item of Electron's clipboard, holding `data` under each type. */
const item = (data: Record<string, string>): ClipboardItemLike => ({
  types: Object.keys(data),
  getType: async (type) => {
    if (!(type in data)) throw new Error(`The type '${type}' was not found in the ClipboardItem`);
    return new Blob([data[type]]);
  },
});

/** A clipboard holding an image, files, both or nothing, as Finder and a screenshot leave it. */
const clipboard = (o: { image?: string; files?: string[]; urls?: string[] }): ClipboardLike => ({
  read: async () => {
    const first: Record<string, string> = { 'text/plain': 'some words' };
    if (o.image) first['image/png'] = o.image;
    if (o.files) first[rawFormat('NSFilenamesPboardType')] = filenames(...o.files);
    const urls = o.urls ?? [];
    if (urls.length === 0) return [item(first)];
    // Each copied file is an item of its own, with its file URL.
    return urls.map((url, i) =>
      item(i === 0 ? { ...first, [rawFormat('public.file-url')]: url } : { [rawFormat('public.file-url')]: url }),
    );
  },
});

/** Files on a fake disk: their size, whether each is a regular file, and the image nativeImage makes of it. */
const disk = (files: Record<string, { size?: number; regular?: boolean; image?: string }>) => {
  const reads: string[] = [];
  const deps: Omit<ClipboardDeps, 'clipboard'> = {
    lstat: (path) => {
      const f = files[path];
      if (!f) throw new Error(`ENOENT: ${path}`);
      return { isFile: () => f.regular !== false, size: f.size ?? 1000 };
    },
    imageFromPath: (path) => {
      reads.push(path);
      return image(files[path]?.image);
    },
    imageFromBytes: (bytes) => image(decode(bytes) === 'not an image' ? '' : `png:${decode(bytes)}`),
  };
  return { deps, reads };
};

describe('readClipboardImages', () => {
  it("gives the clipboard's image as one PNG when no file was copied", async () => {
    const { deps } = disk({});
    const got = await readClipboardImages({ ...deps, clipboard: clipboard({ image: 'shot' }) });
    expect(got).toHaveLength(1);
    expect(got[0].type).toBe('image/png');
    expect(got[0].name).toBe('Pasted image.png');
    expect(decode(got[0].bytes)).toBe('png:shot');
  });

  it("gives nothing for a clipboard with neither, or an image nativeImage can't read", async () => {
    const { deps } = disk({});
    expect(await readClipboardImages({ ...deps, clipboard: clipboard({}) })).toEqual([]);
    expect(await readClipboardImages({ ...deps, clipboard: clipboard({ image: 'not an image' }) })).toEqual([]);
  });

  it('turns image files copied in Finder into PNGs named after them, and leaves out the rest', async () => {
    const { deps, reads } = disk({
      '/p/a.png': { image: 'A' },
      '/p/b.HEIC': { image: 'B' },
      '/p/notes.pdf': { image: 'P' },
      '/p/c.tiff': { image: 'C' },
    });
    const got = await readClipboardImages({
      ...deps,
      // Finder puts each file's icon on the clipboard too, which is not what was copied.
      clipboard: clipboard({ image: 'icon', files: ['/p/a.png', '/p/notes.pdf', '/p/b.HEIC', '/p/c.tiff'] }),
    });
    expect(got.map((f) => f.name)).toEqual(['a.png', 'b.png', 'c.png']);
    expect(got.map((f) => decode(f.bytes))).toEqual(['A', 'B', 'C']);
    expect(got.every((f) => f.type === 'image/png')).toBe(true);
    expect(reads).not.toContain('/p/notes.pdf');
  });

  it('reads files copied as one item each, by their file URLs', async () => {
    const { deps } = disk({ '/p/a.png': { image: 'A' }, '/p/b.jpg': { image: 'B' } });
    const got = await readClipboardImages({
      ...deps,
      clipboard: clipboard({ image: 'icon', urls: ['file:///p/a.png', 'file:///p/b.jpg'] }),
    });
    expect(got.map((f) => f.name)).toEqual(['a.png', 'b.png']);
  });

  it("gives no image, not Finder's icon, when the copied files hold none", async () => {
    const { deps } = disk({ '/p/notes.pdf': {} });
    expect(
      await readClipboardImages({ ...deps, clipboard: clipboard({ image: 'icon', files: ['/p/notes.pdf'] }) }),
    ).toEqual([]);
  });

  it('takes at most eight files', async () => {
    const paths = Array.from({ length: 10 }, (_, i) => `/p/${i}.png`);
    const { deps, reads } = disk(Object.fromEntries(paths.map((p) => [p, { image: p }])));
    const got = await readClipboardImages({ ...deps, clipboard: clipboard({ files: paths }) });
    expect(got).toHaveLength(MAX_CLIPBOARD_FILES);
    expect(reads).toHaveLength(MAX_CLIPBOARD_FILES);
  });

  it('skips a file over 20 MB without reading it, and one that is not a regular file', async () => {
    const { deps, reads } = disk({
      '/p/big.png': { size: MAX_CLIPBOARD_FILE_BYTES + 1, image: 'big' },
      '/p/link.png': { regular: false, image: 'link' },
      '/p/ok.png': { size: MAX_CLIPBOARD_FILE_BYTES, image: 'ok' },
    });
    const got = await readClipboardImages({
      ...deps,
      clipboard: clipboard({ files: ['/p/big.png', '/p/link.png', '/p/ok.png'] }),
    });
    expect(got.map((f) => f.name)).toEqual(['ok.png']);
    expect(reads).toEqual(['/p/ok.png']);
  });

  it("skips a file that can't be read or comes out empty, and one that is gone", async () => {
    const { deps } = disk({ '/p/broken.png': {}, '/p/ok.jpg': { image: 'ok' } });
    const got = await readClipboardImages({
      ...deps,
      clipboard: clipboard({ files: ['/p/gone.png', '/p/broken.png', '/p/ok.jpg'] }),
    });
    expect(got.map((f) => f.name)).toEqual(['ok.png']);
  });

  it('gives nothing when the clipboard itself fails, and skips an item that does', async () => {
    const { deps } = disk({ '/p/ok.png': { image: 'ok' } });
    const broken: ClipboardLike = {
      read: async () => {
        throw new Error('no');
      },
    };
    expect(await readClipboardImages({ ...deps, clipboard: broken })).toEqual([]);
    const half: ClipboardLike = {
      read: async () => [
        { types: [rawFormat('NSFilenamesPboardType')], getType: async () => Promise.reject(new Error('gone')) },
        item({ [rawFormat('public.file-url')]: 'file:///p/ok.png' }),
      ],
    };
    expect((await readClipboardImages({ ...deps, clipboard: half })).map((f) => f.name)).toEqual(['ok.png']);
  });
});

describe('screenshotName', () => {
  it("names the file after the window, without a character a file name can't hold", () => {
    expect(screenshotName('Safari')).toBe('Screenshot of Safari.png');
    expect(screenshotName('a/b: c\n')).toBe('Screenshot of a b c.png');
    expect(screenshotName('   ')).toBe('Screenshot.png');
    expect(screenshotName('x'.repeat(200)).length).toBeLessThanOrEqual('Screenshot of .png'.length + 60);
  });
});

/** A desktopCapturer that returns `list` and records what it was asked. */
const capturer = (o: {
  status?: string;
  list?: SourceLike[];
  own?: string[];
  displays?: { id: number; size: { width: number; height: number }; scaleFactor: number }[];
}) => {
  const asked: Parameters<CapturerDeps['getSources']>[0][] = [];
  const deps: CapturerDeps = {
    status: () => o.status ?? 'granted',
    getSources: async (options) => {
      asked.push(options);
      const sizeLabel = `${options.thumbnailSize.width}x${options.thumbnailSize.height}`;
      return (o.list ?? [])
        .filter((s) => options.types.includes(s.id.startsWith('screen:') ? 'screen' : 'window'))
        .map((s) => ({ ...s, thumbnail: image(`${s.id}@${sizeLabel}`) }));
    },
    ownSourceIds: () => o.own ?? [],
    displays: () => o.displays ?? [{ id: 1, size: { width: 1512, height: 982 }, scaleFactor: 2 }],
  };
  return { deps, asked };
};

const source = (id: string, name: string, display_id = ''): SourceLike => ({
  id,
  name,
  display_id,
  thumbnail: image(),
});

describe('ScreenCapture', () => {
  const list = [
    source('window:10:0', 'Safari — Apple'),
    source('window:20:0', 'Quail'),
    source('screen:1:0', 'Entire screen', '1'),
  ];

  it("lists screens then windows, small, and leaves out Quail's own windows", async () => {
    const { deps, asked } = capturer({ list, own: ['window:20:0'] });
    const got = await new ScreenCapture(deps).sources(1);
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.sources.map((s) => [s.id, s.kind, s.name])).toEqual([
      ['screen:1:0', 'screen', 'Entire screen'],
      ['window:10:0', 'window', 'Safari — Apple'],
    ]);
    expect(got.sources[0].thumbnail).toMatch(/^data:image\/png;base64,/);
    expect(asked[0].types).toEqual(['window', 'screen']);
    expect(asked[0].thumbnailSize.width).toBe(320);
  });

  it('matches its own windows by the window part of the id', async () => {
    const { deps } = capturer({ list, own: ['window:20:1'] });
    const got = await new ScreenCapture(deps).sources(1);
    expect(got.ok && got.sources.map((s) => s.id)).not.toContain('window:20:0');
  });

  it('refuses without Screen Recording, naming where to turn it on, and lists nothing', async () => {
    for (const status of ['denied', 'restricted', 'unknown', 'not-determined']) {
      const { deps } = capturer({ status, list });
      const capture = new ScreenCapture(deps);
      expect(await capture.sources(1), status).toEqual({ ok: false, error: SCREEN_RECORDING_ERROR });
      expect(await capture.capture(1, 'window:10:0')).toEqual({ ok: false, error: SCREEN_RECORDING_ERROR });
    }
    expect(SCREEN_RECORDING_ERROR).toContain('System Settings ▸ Privacy & Security ▸ Screen Recording');
  });

  it('asks macOS once when Screen Recording has not been decided, so its question comes up', async () => {
    const { deps, asked } = capturer({ status: 'not-determined', list });
    await new ScreenCapture(deps).sources(1);
    expect(asked).toHaveLength(1);
    const denied = capturer({ status: 'denied', list });
    await new ScreenCapture(denied.deps).sources(1);
    expect(denied.asked).toHaveLength(0);
  });

  it('captures a screen at its full size in pixels', async () => {
    const { deps, asked } = capturer({ list });
    const capture = new ScreenCapture(deps);
    await capture.sources(1);
    const got = await capture.capture(1, 'screen:1:0');
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(asked[1]).toEqual({ types: ['screen'], thumbnailSize: { width: 3024, height: 1964 } });
    expect(decode(got.file.bytes)).toBe('screen:1:0@3024x1964');
    expect(got.file).toMatchObject({ name: 'Screenshot of Entire screen.png', type: 'image/png' });
  });

  it("captures a window as large as the largest screen's pixels", async () => {
    const { deps, asked } = capturer({
      list,
      displays: [
        { id: 1, size: { width: 1512, height: 982 }, scaleFactor: 2 },
        { id: 2, size: { width: 2560, height: 1440 }, scaleFactor: 2 },
      ],
    });
    const capture = new ScreenCapture(deps);
    await capture.sources(1);
    const got = await capture.capture(1, 'window:10:0');
    expect(asked[1]).toEqual({ types: ['window'], thumbnailSize: { width: 5120, height: 2880 } });
    expect(got.ok && got.file.name).toBe('Screenshot of Safari — Apple.png');
  });

  it('captures only an id from the latest list it gave that same page', async () => {
    const { deps, asked } = capturer({ list, own: ['window:20:0'] });
    const capture = new ScreenCapture(deps);
    // Nothing listed yet.
    expect((await capture.capture(1, 'window:10:0')).ok).toBe(false);
    await capture.sources(1);
    // Another page, Quail's own window, something never listed, and not an id at all.
    expect((await capture.capture(2, 'window:10:0')).ok).toBe(false);
    expect((await capture.capture(1, 'window:20:0')).ok).toBe(false);
    expect((await capture.capture(1, 'window:99:0')).ok).toBe(false);
    for (const id of [undefined, 7, { id: 'window:10:0' }]) expect((await capture.capture(1, id)).ok).toBe(false);
    expect(asked).toHaveLength(1);
    // Forgotten when the page goes.
    capture.forget(1);
    expect((await capture.capture(1, 'window:10:0')).ok).toBe(false);
  });

  it('says so when the window closed since the list, or comes out empty', async () => {
    const { deps } = capturer({ list });
    const capture = new ScreenCapture(deps);
    await capture.sources(1);
    deps.getSources = async () => [];
    const gone = await capture.capture(1, 'window:10:0');
    expect(gone.ok).toBe(false);
    if (!gone.ok) expect(gone.error).toMatch(/closed/);
    deps.getSources = async () => [{ ...list[0], thumbnail: image() }];
    expect((await capture.capture(1, 'window:10:0')).ok).toBe(false);
  });

  it("says why when desktopCapturer fails, and doesn't throw", async () => {
    const { deps } = capturer({ list });
    deps.getSources = async () => {
      throw new Error('boom');
    };
    const got = await new ScreenCapture(deps).sources(1);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toContain('boom');
  });
});
