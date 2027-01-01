import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COMMAND_DESCRIPTORS, descriptorFor } from '../src/interaction/commands';
import { SLASH_COMMANDS } from '../src/ui/slash';

const ALIASES = {
  '/help': ['/?'],
  '/permissions': ['/hooks'],
  '/memory': ['/memories'],
  '/exit': ['/quit'],
};

describe('command descriptors', () => {
  it('has the 48 built-in commands', () => {
    expect(COMMAND_DESCRIPTORS).toHaveLength(48);
  });

  it('gives each command a unique id of slash: plus its name', () => {
    const ids = COMMAND_DESCRIPTORS.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const d of COMMAND_DESCRIPTORS) expect(d.id).toBe(`slash:${d.name}`);
  });

  it('has exactly the four aliases the TUI has always had', () => {
    const withAliases = COMMAND_DESCRIPTORS.filter((d) => d.aliases.length > 0);
    expect(Object.fromEntries(withAliases.map((d) => [d.name, [...d.aliases]]))).toEqual(ALIASES);
  });

  it('marks eighteen commands as waiting for idle', () => {
    expect(COMMAND_DESCRIPTORS.filter((d) => d.waitsForIdle)).toHaveLength(18);
  });

  it('never gives an alias the same text as a command name', () => {
    const names = new Set(COMMAND_DESCRIPTORS.map((d) => d.name));
    for (const d of COMMAND_DESCRIPTORS) for (const a of d.aliases) expect(names.has(a)).toBe(false);
  });

  it('resolves names and aliases through descriptorFor', () => {
    expect(descriptorFor('/quit')?.name).toBe('/exit');
    expect(descriptorFor('/exit')?.name).toBe('/exit');
    expect(descriptorFor('/nope')).toBeUndefined();
  });

  it('gives every command a destination, a category and an args value', () => {
    for (const d of COMMAND_DESCRIPTORS) {
      expect(d.destination.length, d.name).toBeGreaterThan(0);
      expect(d.category, d.name).toBeTruthy();
      expect(['none', 'words', 'text', 'path'], d.name).toContain(d.args);
    }
  });

  it('gives every command a title of its own, short and in sentence case, for the action search', () => {
    const titles = COMMAND_DESCRIPTORS.map((d) => d.title);
    expect(new Set(titles).size).toBe(titles.length);
    for (const title of titles) {
      expect(title).toMatch(/^[A-Z][^.]*[^.\s]$/);
      expect(title.length, title).toBeLessThanOrEqual(40);
    }
  });

  it('says what to ask for before a command that does nothing alone', () => {
    const asking = COMMAND_DESCRIPTORS.filter((d) => d.needsWords !== undefined);
    expect(asking.map((d) => [d.name, d.needsWords])).toEqual([
      ['/image', 'What to draw'],
      ['/rename', 'New title'],
      ['/tell-me-when', 'What to tell you about'],
    ]);
  });

  it('says what /doctor, /trust and /web really cover', () => {
    const help = (name: string) => descriptorFor(name)?.help ?? '';
    expect(help('/doctor')).toMatch(/^check llama-server \(or Ollama\)/);
    for (const part of ['settings', 'instructions', 'agents', 'skills', 'language servers'])
      expect(help('/trust')).toContain(part);
    expect(help('/web')).toContain('ask and chat');
  });

  it('does not tell a page’s /help to paste a key, which only the terminal takes', () => {
    const help = descriptorFor('/connect')?.help ?? '';
    expect(help).toContain('API key');
    expect(help).not.toMatch(/paste/);
  });

  it('keeps SLASH_COMMANDS in the same order with the same metadata', () => {
    const fromDescriptors = COMMAND_DESCRIPTORS.map((d) => [
      d.name,
      d.help,
      d.aliases.length ? [...d.aliases] : undefined,
      d.waitsForIdle,
    ]);
    const fromSlash = SLASH_COMMANDS.map((c) => [c.name, c.help, c.aliases, c.waitsForIdle ?? false]);
    expect(fromSlash).toEqual(fromDescriptors.map(([n, h, a, w]) => [n, h, a, w ?? false]));
  });

  it('gives every SLASH_COMMANDS entry a run function', () => {
    for (const c of SLASH_COMMANDS) expect(typeof c.run, c.name).toBe('function');
  });

  it('keeps the catalogue free of Ink, React and the TUI', () => {
    for (const file of ['commands.ts', 'effects.ts']) {
      const source = readFileSync(new URL(`../src/interaction/${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/from '\.\.\/ui/);
      expect(source, file).not.toMatch(/from 'ink'/);
      expect(source, file).not.toMatch(/from 'react'/);
    }
  });
});
