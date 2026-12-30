import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { removeEmptyTable, saveConfigValue, saveModelChoice, setTomlString, setTomlValue } from '../src/config/edit';
import { removeMcpServerFromFile, saveMcpServer } from '../src/config/mcpedit';

describe('setTomlString', () => {
  it('replaces an existing key and keeps comments around it', () => {
    const text =
      '# my config\nhost = "x"\n\n[models]\n# the coder\ncode = "old"   # was fast\nchat = "c"\n\n[ui]\nfullscreen = true\n';
    const out = setTomlString(text, 'models', 'code', 'openrouter/qwen/qwen3-coder');
    expect(out).toBe(
      '# my config\nhost = "x"\n\n[models]\n# the coder\ncode = "openrouter/qwen/qwen3-coder"   # was fast\nchat = "c"\n\n[ui]\nfullscreen = true\n',
    );
    expect(parse(out)).toMatchObject({
      models: { code: 'openrouter/qwen/qwen3-coder', chat: 'c' },
      ui: { fullscreen: true },
    });
  });
  it('adds the key at the end of the table, before the next one', () => {
    const out = setTomlString('[models]\nchat = "c"\n\n[ui]\nmouse = true\n', 'models', 'code', 'm');
    expect(out).toBe('[models]\nchat = "c"\ncode = "m"\n\n[ui]\nmouse = true\n');
  });
  it('ignores commented-out keys and keys in other tables', () => {
    const out = setTomlString('[models]\n# code = "x"\n[think]\ncode = true\n', 'models', 'code', 'm');
    expect(parse(out)).toEqual({ models: { code: 'm' }, think: { code: true } });
    expect(out).toContain('# code = "x"');
  });
  it('creates the table, or the file', () => {
    expect(setTomlString('host = "x"\n', 'models', 'chat', 'm')).toBe('host = "x"\n\n[models]\nchat = "m"\n');
    expect(setTomlString('', 'models', 'chat', 'm')).toBe('[models]\nchat = "m"\n');
  });
  it('quotes values safely', () => {
    expect(parse(setTomlString('', 'models', 'chat', 'a"b\\c'))).toEqual({ models: { chat: 'a"b\\c' } });
  });
  it('keeps a comment that has quotes in it, after the replaced value', () => {
    expect(setTomlString('[models]\ncode = "old"  # the "fast" one\n', 'models', 'code', 'new:1b')).toBe(
      '[models]\ncode = "new:1b"  # the "fast" one\n',
    );
  });
  it('finds the end of a quoted value that contains an escaped quote', () => {
    const out = setTomlString('[models]\ncode = "a \\" b"  # note\n', 'models', 'code', 'new:1b');
    expect(out).toBe('[models]\ncode = "new:1b"  # note\n');
  });
  it('keeps the comment after an unquoted value', () => {
    expect(setTomlString('[models]\ncode = 5 # five\n', 'models', 'code', 'new:1b')).toBe(
      '[models]\ncode = "new:1b" # five\n',
    );
  });
  it('replaces a key written with quotes around its name', () => {
    const out = setTomlString('[models]\n"code" = "a"\n', 'models', 'code', 'new:1b');
    expect(parse(out)).toEqual({ models: { code: 'new:1b' } });
  });
  it('refuses an inline table rather than write a file quail cannot read', () => {
    expect(() => setTomlString('models = { code = "a" }\n', 'models', 'code', 'new:1b')).toThrow(/by hand/);
  });
  it('refuses dotted keys rather than write a file quail cannot read', () => {
    expect(() => setTomlString('models.code = "a"\n', 'models', 'code', 'new:1b')).toThrow(/by hand/);
  });
});

describe('saveModelChoice', () => {
  it('creates config.toml 0600, and its directory, when neither exists', () => {
    const umask = process.umask(0o022);
    try {
      const p = join(mkdtempSync(join(tmpdir(), 'quail-configedit-')), 'quail', 'config.toml');
      saveModelChoice(p, 'code', 'ornith-1.5:9b');
      expect(readFileSync(p, 'utf8')).toBe('[models]\ncode = "ornith-1.5:9b"\n');
      expect(statSync(p).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(umask);
    }
  });
  it('leaves the file alone when the edit cannot be made safely', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'quail-configedit-')), 'config.toml');
    const before = 'models = { code = "a" }\n';
    writeFileSync(p, before);
    expect(() => saveModelChoice(p, 'code', 'new:1b')).toThrow(/by hand/);
    expect(readFileSync(p, 'utf8')).toBe(before);
  });
});

describe('a config.toml that cannot be read', () => {
  const KEY = 'sk-or-v1-0123456789abcdef';
  /** Saves maxSteps to a file holding `text`, which must stay as it is; returns the sentence that refused it. */
  const refused = (text: string, save = (p: string) => saveConfigValue(p, undefined, 'maxSteps', 40)) => {
    const p = join(mkdtempSync(join(tmpdir(), 'quail-configedit-')), 'config.toml');
    writeFileSync(p, text);
    let said = '';
    try {
      save(p);
    } catch (e) {
      said = (e as Error).message;
    }
    expect(readFileSync(p, 'utf8')).toBe(text);
    expect(said).not.toContain(KEY);
    return said;
  };

  it('is left alone, and the line that is shell syntax is named with what to do, without its value', () => {
    expect(refused(`maxSteps = 30\n\nOPENROUTER_API_KEY=${KEY}\n`)).toBe(
      "config.toml can't be changed because of line 3: `OPENROUTER_API_KEY=…` is shell syntax, not TOML. " +
        'Put `export OPENROUTER_API_KEY=…` in your shell profile (e.g. ~/.zshrc) and remove the line; ' +
        'the openrouter provider reads it from there. Then try again.',
    );
    expect(refused(`export MY_TOKEN=${KEY}\n`)).toContain('because of line 1: `MY_TOKEN=…` is shell syntax');
    // A line of that shape which is TOML is not the one in the way.
    expect(refused(`EDITOR="vim"\nMY_TOKEN=${KEY}\n`)).toContain('because of line 2: `MY_TOKEN=…`');
  });

  it('is left alone, and the line in the way is named, not a rule that is wrong as well', () => {
    expect(refused(`EDITOR="vim"\nEDITOR="${KEY}"\n[permissions]\ndeny = ["Bash(fake *)"]\n`)).toBe(
      "config.toml can't be changed because of line 2: `EDITOR` is already set above. Keep one of them. Then try again.",
    );
  });

  it('is left alone, and a line with another mistake is named, without its value', () => {
    expect(refused(`maxSteps = 30\nuserName = ${KEY}\n`)).toMatch(
      /^config\.toml can't be changed because line 2 can't be read \([a-z -]+\)\. Correct that line, then try again\.$/,
    );
    // Not even when the new value would put it right: what else is wrong with the file is not known.
    expect(refused('maxSteps = \n')).toContain("because line 1 can't be read");
    // A mistake on one line and a shell line on another: the one that stops quail from starting comes first.
    expect(refused(`MY_TOKEN=${KEY}\nmaxSteps = \n`)).toContain("because line 2 can't be read");
  });

  it('takes the save once the line is corrected, and a line of that shape that is TOML does not stop one', () => {
    expect(setTomlValue('maxSteps = 30\n', undefined, 'maxSteps', 40)).toBe('maxSteps = 40\n');
    expect(setTomlValue('EDITOR="vim"\n', undefined, 'maxSteps', 40)).toBe('EDITOR="vim"\nmaxSteps = 40\n');
  });

  it('says the same about a server that is added or removed', () => {
    const text = `OPENROUTER_API_KEY=${KEY}\n[mcp.servers.gh]\ncommand = "npx"\n`;
    expect(refused(text, (p) => saveMcpServer(p, 'db', { command: 'npx' }))).toContain('because of line 1');
    expect(refused(text, (p) => removeMcpServerFromFile(p, 'gh'))).toContain('because of line 1');
  });
});

describe('setTomlValue', () => {
  it('replaces a top-level boolean and keeps its trailing comment', () => {
    const text = 'autoApprove = true      # start code mode\n\n[models]\nchat = "c"\n';
    const out = setTomlValue(text, undefined, 'autoApprove', false);
    expect(out).toBe('autoApprove = false      # start code mode\n\n[models]\nchat = "c"\n');
    expect(parse(out)).toMatchObject({ autoApprove: false, models: { chat: 'c' } });
  });
  it('uncomments a commented template line in the top section', () => {
    const out = setTomlValue('# maxSteps = 30\n\n[models]\nchat = "c"\n', undefined, 'maxSteps', 60);
    expect(out).toBe('maxSteps = 60\n\n[models]\nchat = "c"\n');
  });
  it('uncomments a commented line in a table and keeps its comment at the same spacing', () => {
    const out = setTomlValue('[ui]\n# notifyAfter = 20    # seconds a turn must take\n', 'ui', 'notifyAfter', 30);
    expect(out).toBe('[ui]\nnotifyAfter = 30    # seconds a turn must take\n');
    expect(parse(out)).toEqual({ ui: { notifyAfter: 30 } });
  });
  it('adds a number to an existing table', () => {
    const out = setTomlValue('[ui]\nfullscreen = true\n', 'ui', 'notifyAfter', 30);
    expect(out).toBe('[ui]\nfullscreen = true\nnotifyAfter = 30\n');
    expect(parse(out)).toEqual({ ui: { fullscreen: true, notifyAfter: 30 } });
  });
  it('creates a missing table at the end of the file', () => {
    expect(setTomlValue('host = "x"\n', 'voice', 'rate', 120)).toBe('host = "x"\n\n[voice]\nrate = 120\n');
    expect(setTomlValue('', 'ui', 'mouse', true)).toBe('[ui]\nmouse = true\n');
  });
  it('adds a top-level key after the last top-level key, before the first table', () => {
    const out = setTomlValue('# top\nhost = "x"\n# note\n[models]\nchat = "c"\n', undefined, 'maxSteps', 60);
    expect(out).toBe('# top\nhost = "x"\nmaxSteps = 60\n# note\n[models]\nchat = "c"\n');
    expect(parse(out)).toEqual({ host: 'x', maxSteps: 60, models: { chat: 'c' } });
  });
  it('adds a top-level key to a file that starts with a [models] header, before the header', () => {
    const out = setTomlValue('[models]\nchat = "c"\n', undefined, 'maxSteps', 60);
    expect(out).toBe('maxSteps = 60\n[models]\nchat = "c"\n');
    expect(parse(out)).toEqual({ maxSteps: 60, models: { chat: 'c' } });
  });
  it('writes strings and booleans that read back exactly', () => {
    const out = setTomlValue('', 'web', 'searxngUrl', 'http://h:8080/s"x');
    expect(parse(out)).toEqual({ web: { searxngUrl: 'http://h:8080/s"x' } });
    expect(parse(setTomlValue('', 'ui', 'mouse', false))).toEqual({ ui: { mouse: false } });
  });
  it('throws rather than write NaN or Infinity', () => {
    expect(() => setTomlValue('', 'ui', 'notifyAfter', Number.NaN)).toThrow(/finite/);
    expect(() => setTomlValue('', 'ui', 'notifyAfter', Number.POSITIVE_INFINITY)).toThrow(/finite/);
  });
});

describe('removeEmptyTable', () => {
  it('takes an empty table out, and leaves one alone that is only written in a text', () => {
    expect(removeEmptyTable('a = 1\n\n[mail]\n\n[other]\nb = 2\n', 'mail')).toBe('a = 1\n\n[other]\nb = 2\n');
    const text = 'x = """\n[mail]\n\n[other]\n"""\n';
    expect(removeEmptyTable(text, 'mail')).toBe(text);
  });
});
