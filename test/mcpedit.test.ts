import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { CONFIG_TEMPLATE } from '../src/config';
import {
  MCP_SERVER_NAME,
  mcpServerProblem,
  removeMcpServer,
  removeMcpServerFromFile,
  saveMcpServer,
  setMcpServer,
} from '../src/config/mcpedit';
import type { McpServerConfig } from '../src/mcp/transport';

const servers = (text: string) =>
  ((parse(text) as { mcp?: { servers?: Record<string, unknown> } }).mcp?.servers ?? {}) as Record<string, unknown>;
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const tempConfig = () => join(mkdtempSync(join(tmpdir(), 'quail-mcpedit-')), 'config.toml');

describe('setMcpServer', () => {
  it('appends a stdio server with args and env in the documented order', () => {
    const cfg: McpServerConfig = {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp/notes'],
      env: { TOKEN: '$NOTES_TOKEN', 'my.key': 'v' },
      trust: false,
      startup_timeout: 30,
    };
    const out = setMcpServer('host = "x"\n', 'fs', cfg);
    expect(out).toBe(
      [
        'host = "x"',
        '',
        '[mcp.servers.fs]',
        'command = "npx"',
        'trust = false',
        'startup_timeout = 30',
        'args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/notes"]',
        '[mcp.servers.fs.env]',
        'TOKEN = "$NOTES_TOKEN"',
        '"my.key" = "v"',
        '',
      ].join('\n'),
    );
    expect(plain(servers(out).fs)).toEqual(cfg);
  });

  it('appends an http server with headers', () => {
    const cfg: McpServerConfig = { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer $T' } };
    const out = setMcpServer('', 'remote', cfg);
    expect(out).toBe(
      '[mcp.servers.remote]\nurl = "https://example.com/mcp"\n[mcp.servers.remote.headers]\nAuthorization = "Bearer $T"\n',
    );
    expect(plain(parse(out))).toEqual({ mcp: { servers: { remote: cfg } } });
  });

  it('replaces a block with its sub-tables, keeping comments above it and elsewhere', () => {
    const text = [
      '# top comment',
      'host = "x"',
      '',
      '# the notes server',
      '[mcp.servers.fs]',
      'command = "old"',
      '# inside the block',
      'args = ["a"]',
      '',
      '[mcp.servers.fs.env]',
      'OLD = "1"',
      '',
      '[mcp.servers.fs.headers]',
      'X = "y"',
      '',
      '# about the other one',
      '[mcp.servers.other]',
      'command = "keep"   # trailing',
      '',
      '[ui]',
      'mouse = true',
      '',
    ].join('\n');
    const cfg: McpServerConfig = { command: 'new', env: { NEW: '2' } };
    const out = setMcpServer(text, 'fs', cfg);
    expect(out).toBe(
      [
        '# top comment',
        'host = "x"',
        '',
        '# the notes server',
        '[mcp.servers.fs]',
        'command = "new"',
        '[mcp.servers.fs.env]',
        'NEW = "2"',
        '',
        '# about the other one',
        '[mcp.servers.other]',
        'command = "keep"   # trailing',
        '',
        '[ui]',
        'mouse = true',
        '',
      ].join('\n'),
    );
    expect(plain(parse(out))).toEqual({
      host: 'x',
      mcp: { servers: { fs: cfg, other: { command: 'keep' } } },
      ui: { mouse: true },
    });
  });

  it("keeps the template's commented MCP examples", () => {
    const out = setMcpServer(CONFIG_TEMPLATE, 'fs', { command: 'npx' });
    expect(out.startsWith(CONFIG_TEMPLATE.replace(/\n*$/, ''))).toBe(true);
    expect(out).toContain('# [mcp.servers.fs]\n# command = "npx"');
    expect(out).toContain('# [mcp.servers.remote]');
    const { mcp, ...rest } = parse(out) as Record<string, unknown>;
    const { mcp: _none, ...before } = parse(CONFIG_TEMPLATE) as Record<string, unknown>;
    expect(rest).toEqual(before);
    expect(plain(mcp)).toEqual({ servers: { fs: { command: 'npx' } } });
  });

  it('round-trips values with quotes, #, backslashes, newlines and DEL', () => {
    const tricky = 'say "hi" # not a comment \\ back\nslash\ttab\u007f end';
    const cfg: McpServerConfig = {
      command: tricky,
      cwd: 'C:\\dir',
      enabled: true,
      trust: true,
      inheritEnv: false,
      permissions: 'quail',
      sandbox: false,
      startup_timeout: 2.5,
      args: [tricky, "it's", ''],
      env: { 'key with "quote"': tricky, '': 'empty key' },
      headers: undefined,
    };
    const out = setMcpServer('', 'odd', cfg);
    const { headers: _h, ...expected } = cfg;
    expect(plain(servers(out).odd)).toEqual(expected);
  });

  it('writes an empty env as an empty sub-table', () => {
    const out = setMcpServer('', 'e', { command: 'x', env: {} });
    expect(plain(servers(out).e)).toEqual({ command: 'x', env: {} });
  });

  it('refuses an inline-table server', () => {
    const text = '[mcp.servers]\nfs = { command = "npx" }\n';
    expect(() => setMcpServer(text, 'fs', { command: 'y' })).toThrow(/by hand/);
    expect(() => removeMcpServer(text, 'fs')).toThrow(/by hand/);
  });

  it('refuses a server written as dotted keys', () => {
    const text = '[mcp]\nservers.fs.command = "npx"\n';
    expect(() => setMcpServer(text, 'fs', { command: 'y' })).toThrow(/by hand/);
  });

  it('refuses when a sub-table of the server sits elsewhere in the file', () => {
    const text = '[mcp.servers.fs]\ncommand = "a"\n\n[ui]\nmouse = true\n\n[mcp.servers.fs.env]\nA = "1"\n';
    expect(() => setMcpServer(text, 'fs', { command: 'b' })).toThrow();
    expect(() => removeMcpServer(text, 'fs')).toThrow();
  });

  it('refuses a config that does not parse', () => {
    expect(() => setMcpServer('[ui\n', 'fs', { command: 'x' })).toThrow();
  });

  it('rejects bad names and bad configs', () => {
    for (const name of ['a.b', 'x y', '', 'a'.repeat(33)]) {
      expect(() => setMcpServer('', name, { command: 'x' })).toThrow();
    }
    expect(() => setMcpServer('', 'both', { command: 'x', url: 'https://e.com' })).toThrow();
    expect(() => setMcpServer('', 'ftp', { url: 'ftp://e.com' })).toThrow();
  });
});

describe('mcpServerProblem', () => {
  it('accepts good servers', () => {
    expect(mcpServerProblem('fs', { command: 'npx', args: ['a'], env: { A: 'b' } })).toBeUndefined();
    expect(mcpServerProblem('r-1_x', { url: 'http://localhost:3000/mcp', headers: { A: 'b' } })).toBeUndefined();
    expect(MCP_SERVER_NAME.test('a'.repeat(32))).toBe(true);
  });
  it('names each problem in a sentence', () => {
    const cases: [string, McpServerConfig][] = [
      ['a.b', { command: 'x' }],
      ['x y', { command: 'x' }],
      ['', { command: 'x' }],
      ['n', {}],
      ['n', { command: 'x', url: 'https://e.com' }],
      ['n', { url: 'ftp://e.com' }],
      ['n', { url: 'not a url' }],
      ['n', { command: 'x', args: ['a', 1 as unknown as string] }],
      ['n', { command: 'x', env: { A: 1 as unknown as string } }],
      ['n', { url: 'https://e.com', headers: { A: true as unknown as string } }],
      ['n', { command: 'x', startup_timeout: 0 }],
      ['n', { command: 'x', startup_timeout: Number.NaN }],
    ];
    for (const [name, cfg] of cases) {
      const problem = mcpServerProblem(name, cfg);
      expect(problem, JSON.stringify([name, cfg])).toMatch(/\.$/);
    }
  });
  it('takes only the values that say what a server is not kept away from', () => {
    expect(mcpServerProblem('n', { command: 'x', permissions: 'quail', sandbox: false })).toBeUndefined();
    expect(mcpServerProblem('n', { command: 'x', sandbox: 'false' as unknown as boolean })).toBe(
      'sandbox must be true or false.',
    );
    expect(mcpServerProblem('n', { command: 'x', permissions: 'Quail' as 'quail' })).toBe(
      'permissions can only be "quail", which gives the server the permissions Quail has. Leave it out otherwise.',
    );
  });
  it('allows a startup_timeout of up to 600 seconds, and says it is in seconds past that', () => {
    expect(mcpServerProblem('n', { command: 'x', startup_timeout: 600 })).toBeUndefined();
    expect(mcpServerProblem('n', { command: 'x', startup_timeout: 601 })).toBe(
      'startup_timeout is in seconds and can be at most 600 (10 minutes).',
    );
  });
});

describe('removeMcpServer', () => {
  it('removes the block and its sub-tables, leaving the rest', () => {
    const text = [
      'host = "x"',
      '',
      '# the notes server',
      '[mcp.servers.fs]',
      'command = "a"',
      '[mcp.servers.fs.env]',
      'A = "1"',
      '',
      '# the ui',
      '[ui]',
      'mouse = true',
      '',
    ].join('\n');
    const out = removeMcpServer(text, 'fs');
    expect(out).toBe(['host = "x"', '', '# the notes server', '', '# the ui', '[ui]', 'mouse = true', ''].join('\n'));
    expect(parse(out)).toEqual({ host: 'x', ui: { mouse: true } });
  });

  it('removes the last block in the file', () => {
    const out = removeMcpServer('host = "x"\n\n[mcp.servers.fs]\ncommand = "a"\n', 'fs');
    expect(out).toBe('host = "x"\n');
  });

  it('refuses a server that is not there', () => {
    expect(() => removeMcpServer('host = "x"\n', 'fs')).toThrow(/fs/);
  });

  it('round-trips with setMcpServer', () => {
    const base = 'host = "x"\n\n[ui]\nmouse = true\n';
    const added = setMcpServer(base, 'fs', { command: 'npx', env: { A: 'b' } });
    expect(parse(removeMcpServer(added, 'fs'))).toEqual(parse(base));
  });
});

describe('saveMcpServer and removeMcpServerFromFile', () => {
  it('creates the file, then edits and removes the server', () => {
    const path = tempConfig();
    saveMcpServer(path, 'fs', { command: 'npx' });
    expect(plain(servers(readFileSync(path, 'utf8')))).toEqual({ fs: { command: 'npx' } });
    saveMcpServer(path, 'fs', { command: 'node', args: ['s.js'] });
    expect(plain(servers(readFileSync(path, 'utf8')))).toEqual({ fs: { command: 'node', args: ['s.js'] } });
    removeMcpServerFromFile(path, 'fs');
    expect(servers(readFileSync(path, 'utf8'))).toEqual({});
  });

  it('leaves the file unchanged when the edit fails', () => {
    const path = tempConfig();
    const text = '# mine\n[mcp.servers]\nfs = { command = "npx" }\n';
    writeFileSync(path, text);
    expect(() => saveMcpServer(path, 'fs', { command: 'y' })).toThrow();
    expect(() => saveMcpServer(path, 'bad.name', { command: 'y' })).toThrow();
    expect(() => removeMcpServerFromFile(path, 'fs')).toThrow();
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('writes nothing for a bad server when there is no file', () => {
    const path = tempConfig();
    expect(() => saveMcpServer(path, 'x', { url: 'ftp://e.com' })).toThrow();
    expect(existsSync(path)).toBe(false);
  });
});

describe('review follow-ups', () => {
  it('keeps a note at the end of the file after set and remove', () => {
    const text = '[mcp.servers.fs]\ncommand = "a"\n\n# notes for later\n';
    expect(setMcpServer(text, 'fs', { command: 'b' })).toBe('[mcp.servers.fs]\ncommand = "b"\n\n# notes for later\n');
    expect(removeMcpServer(text, 'fs')).toBe('# notes for later\n');
  });

  it('keeps a mostly-LF file LF when one line ends in CRLF (#320)', () => {
    const text = 'host = "x"\r\n\n[mcp.servers.fs]\ncommand = "a"\n\n[ui]\nmouse = true\n';
    expect(removeMcpServer(text, 'fs')).toBe('host = "x"\n\n[ui]\nmouse = true\n');
  });

  it('edits a CRLF file and keeps its line endings', () => {
    const text = 'host = "x"\r\n\r\n[mcp.servers.fs] # c\r\ncommand = "a"\r\n\r\n[ui]\r\nmouse = true\r\n';
    const set = setMcpServer(text, 'fs', { command: 'b' });
    expect(set).toBe('host = "x"\r\n\r\n[mcp.servers.fs]\r\ncommand = "b"\r\n\r\n[ui]\r\nmouse = true\r\n');
    const added = setMcpServer(text, 'new', { command: 'n' });
    expect(added.replace(/\r\n/g, '')).not.toContain('\n');
    expect(plain(servers(added))).toEqual({ fs: { command: 'a' }, new: { command: 'n' } });
    expect(removeMcpServer(text, 'fs')).toBe('host = "x"\r\n\r\n[ui]\r\nmouse = true\r\n');
  });

  it('refuses object-prototype names', () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      expect(mcpServerProblem(name, { command: 'x' })).toMatch(/\.$/);
      expect(() => setMcpServer('', name, { command: 'x' })).toThrow();
    }
  });

  it('stops at an [[array]] table after the block', () => {
    const text = '[mcp.servers.fs]\ncommand = "a"\n\n[[hooks]]\nrun = "x"\n';
    expect(setMcpServer(text, 'fs', { command: 'b' })).toBe(
      '[mcp.servers.fs]\ncommand = "b"\n\n[[hooks]]\nrun = "x"\n',
    );
    expect(removeMcpServer(text, 'fs')).toBe('[[hooks]]\nrun = "x"\n');
  });

  it('leaves a server whose name has this one as a prefix alone', () => {
    const text =
      '[mcp.servers.fs]\ncommand = "a"\n\n[mcp.servers.fs2]\ncommand = "two"\n[mcp.servers.fs2.env]\nA = "1"\n';
    expect(plain(servers(setMcpServer(text, 'fs', { command: 'b' })))).toEqual({
      fs: { command: 'b' },
      fs2: { command: 'two', env: { A: '1' } },
    });
    expect(plain(servers(removeMcpServer(text, 'fs')))).toEqual({ fs2: { command: 'two', env: { A: '1' } } });
  });

  it('leaves a quoted header for another server untouched', () => {
    const text = '[mcp.servers."x"]\ncommand = "q"\n\n[mcp.servers.fs]\ncommand = "a"\n';
    const out = setMcpServer(text, 'fs', { command: 'b' });
    expect(out).toBe('[mcp.servers."x"]\ncommand = "q"\n\n[mcp.servers.fs]\ncommand = "b"\n');
    expect(removeMcpServer(text, 'fs')).toBe('[mcp.servers."x"]\ncommand = "q"\n');
  });

  it('skips a commented header before the real one', () => {
    const text = '# [mcp.servers.fs]\n# command = "old"\n\n[mcp.servers.fs]\ncommand = "a"\n';
    expect(setMcpServer(text, 'fs', { command: 'b' })).toBe(
      '# [mcp.servers.fs]\n# command = "old"\n\n[mcp.servers.fs]\ncommand = "b"\n',
    );
    expect(removeMcpServer(text, 'fs')).toBe('# [mcp.servers.fs]\n# command = "old"\n');
  });
});
