import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLASH_COMMANDS } from '../src/ui/slash';
import { buildInventory, type Entry, renderMarkdown, WEB_SEARCH_ENV, WEB_STATUSES } from './parity/inventory';

/**
 * The parity inventory is generated from the code, and committed. This test fails when the two drift apart, so the
 * Mac app's list of what it must cover can't fall behind a command, flag, event, answer, tool or setting added later.
 * `npm run parity` sets UPDATE_PARITY=1 to rewrite docs/parity before the comparison.
 */
const PARITY_DIR = join(__dirname, '..', 'docs', 'parity');
const JSON_PATH = join(PARITY_DIR, 'inventory.json');
const MD_PATH = join(PARITY_DIR, 'inventory.md');

/** Slash commands with `waitsForIdle` set, counted in src/ui/slash.ts. Change this when a command gains or loses it. */
const WAITS_FOR_IDLE_COUNT = 18;
const SLASH_COUNT = 44;
const ALIAS_COUNT = 4;
const CLASSIFICATIONS = ['native', 'engine-only', 'terminal-only', 'not-yet-mapped'];

// A search key exported in the shell would add a web search tool and change the inventory.
for (const key of WEB_SEARCH_ENV) vi.stubEnv(key, undefined);

if (process.env.UPDATE_PARITY === '1') {
  const entries = buildInventory();
  mkdirSync(PARITY_DIR, { recursive: true });
  writeFileSync(JSON_PATH, `${JSON.stringify(entries, null, 2)}\n`);
  writeFileSync(MD_PATH, renderMarkdown(entries));
}

const committed = JSON.parse(readFileSync(JSON_PATH, 'utf8')) as Entry[];
const entries = buildInventory();

describe('parity inventory', () => {
  it('matches the committed docs/parity/inventory.json (run npm run parity after changing the code)', () => {
    expect(committed).toEqual(entries);
  });

  it('matches the committed docs/parity/inventory.md', () => {
    expect(readFileSync(MD_PATH, 'utf8')).toBe(renderMarkdown(entries));
  });

  it('lists every slash command and alias', () => {
    expect(SLASH_COMMANDS).toHaveLength(SLASH_COUNT);
    expect(entries.filter((e) => e.kind === 'slash')).toHaveLength(SLASH_COUNT);
    expect(entries.filter((e) => e.kind === 'alias')).toHaveLength(ALIAS_COUNT);
  });

  it('counts the slash commands that wait for an idle session', () => {
    expect(SLASH_COMMANDS.filter((c) => c.waitsForIdle)).toHaveLength(WAITS_FOR_IDLE_COUNT);
  });

  it('has unique ids', () => {
    const ids = entries.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('never lists an alias under a command name', () => {
    const names = new Set(SLASH_COMMANDS.map((c) => c.name));
    for (const alias of SLASH_COMMANDS.flatMap((c) => c.aliases ?? [])) {
      expect(names.has(alias)).toBe(false);
    }
  });

  it('gives every entry a known classification', () => {
    for (const e of entries) expect(CLASSIFICATIONS).toContain(e.classification);
  });

  it('gives every native entry a destination', () => {
    for (const e of entries.filter((x) => x.classification === 'native')) {
      expect(e.destination, e.id).not.toBe('');
    }
  });
});

describe('what the Mac app does natively', () => {
  const native = entries.filter((e) => e.classification === 'native');

  it('is recorded, so the inventory shows real coverage', () => {
    expect(native.length).toBeGreaterThan(0);
    for (const id of ['answer:yes', 'answer:no', 'slash:/auto', 'flag:--continue', 'session-command:code'])
      expect(native.map((e) => e.id)).toContain(id);
  });

  it('names a place in the app and a test that exists for each item', () => {
    const root = join(__dirname, '..');
    for (const e of native) {
      expect(e.destination, e.id).not.toMatch(/^\s*$|TODO|TBD/);
      expect(e.test, e.id).not.toBe('');
      expect(existsSync(join(root, e.test.split('#')[0])), `${e.id}: ${e.test}`).toBe(true);
    }
  });
});

describe('what the browser does', () => {
  it('no inventory id is unmapped for the web', () => {
    const unmapped = entries.filter((e) => !WEB_STATUSES.includes(e.web?.status)).map((e) => e.id);
    expect(unmapped).toEqual([]);
  });

  it("starts every mode from home's Mode picker, work included", () => {
    for (const mode of ['chat', 'code', 'work', 'ask']) {
      const web = entries.find((e) => e.id === `session-command:${mode}`)?.web;
      expect(web?.status, mode).toBe('native');
      expect(web?.destination, mode).toMatch(/^Home: /);
    }
  });

  it('says what /tune opens in the app and in the browser, and which values only the app sets', () => {
    const tune = entries.find((e) => e.id === 'slash:/tune');
    expect(tune?.classification).toBe('native');
    expect(tune?.destination).toMatch(/dialog.*Reload model/);
    expect(tune?.web.destination).toMatch(/dialog.*only shown/);
    expect([tune?.test, tune?.web.test]).toEqual(['test/web-tune.test.ts', 'test/web-tune.test.ts']);
  });

  it('names a place in the web app and a test that exists for each native item, and a reason for the rest', () => {
    const root = join(__dirname, '..');
    for (const e of entries) {
      if (e.web.status === 'native') {
        expect(e.web.destination, e.id).toMatch(/\S/);
        expect(existsSync(join(root, e.web.test ?? '')), `${e.id}: ${e.web.test}`).toBe(true);
      }
      if (e.web.status === 'not-in-browser') expect(e.web.reason, e.id).toMatch(/\S/);
    }
  });
});
