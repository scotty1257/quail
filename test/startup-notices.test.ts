import { describe, expect, it } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { Session } from '../src/agent/session';
import { startupNotices } from '../src/ui/transcript';

const session = (over: Record<string, unknown> = {}) =>
  ({
    conversation: Conversation.load(),
    title: null,
    auto: false,
    cwd: '/tmp/p',
    settings: {},
    config: { sandbox: false, configIssues: [] },
    ...over,
  }) as unknown as Session;

describe('startupNotices', () => {
  it('says nothing for a fresh, healthy session', () => {
    expect(startupNotices(session(), { mcp: [] })).toEqual([]);
  });

  it('says when code mode was picked because the folder is a git repo', () => {
    expect(startupNotices(session(), { mcp: [], codeFromRepo: true })).toEqual([
      ['Code mode: this folder is a git repo. Type /chat for the personal assistant.', 'info'],
    ]);
  });

  it('says what the start-up trust picker turned on', () => {
    expect(startupNotices(session(), { mcp: [], trusted: 'Trusted AGENTS.md as it is now.' })).toEqual([
      ['Trusted AGENTS.md as it is now.', 'ok'],
    ]);
  });

  it('names the MCP tools skipped because their name was taken', () => {
    const skipped =
      'MCP server "web": skipped its tool "search" because the name web_search is taken; rename the server in [mcp.servers.web] to use it.';
    expect(startupNotices(session(), { mcp: [], mcpSkipped: [skipped] })).toEqual([[skipped, 'warn']]);
  });

  it('lists what to know, in order', () => {
    const s = session({
      conversation: Conversation.load({ messages: [{ role: 'user', content: 'hi' }] }),
      title: 'Fix the bug',
      settings: { untrusted: 'Project settings are not trusted' },
      config: { sandbox: false, configIssues: [{ path: 'ui.mouse', message: 'must be true or false' }] },
      worktree: { branch: 'quail/x', path: '/tmp/w' },
    });
    const mcp = [
      { name: 'ok', alive: true },
      { name: 'docs', alive: false, error: 'spawn ENOENT' },
      { name: 'quiet', alive: false },
    ];
    expect(startupNotices(s, { mcp })).toEqual([
      ['Resumed “Fix the bug”', 'ok'],
      ['Project settings are not trusted', 'warn'],
      ["MCP server docs didn't start: spawn ENOENT (/mcp)", 'warn'],
      ["MCP server quiet didn't start: unknown error (/mcp)", 'warn'],
      ['config.toml: ui.mouse must be true or false (quail doctor checks it)', 'warn'],
      ['Working in worktree quail/x (/tmp/w)', 'info'],
    ]);
  });

  it('names a worktree on one line, in the order its branch and its path are written', () => {
    const s = session({ worktree: { branch: 'a\u202Eb', path: '/tmp/❤️\u202E\n✓ c' } });
    expect(startupNotices(s, { mcp: [] })).toEqual([['Working in worktree a\\u202eb (/tmp/❤️\\u202e\\n✓ c)', 'info']]);
  });

  it('leaves out the setup warnings in one-shot ask mode', () => {
    const s = session({
      settings: { untrusted: 'untrusted' },
      config: { sandbox: false, configIssues: [{ path: 'a', message: 'b' }] },
    });
    expect(startupNotices(s, { oneShot: true, mcp: [] })).toEqual([]);
  });

  it('says that the project’s rules are off whenever its settings can’t be read, in ask mode too', () => {
    for (const field of ['unreadable', 'mistakes'])
      for (const oneShot of [false, true]) {
        const s = session({ settings: { [field]: 'settings.toml has a mistake' } });
        expect(startupNotices(s, { oneShot, mcp: [] })).toEqual([['settings.toml has a mistake', 'warn']]);
      }
  });

  it('says that quail goes by --deny when the same rule is in --allow too, in ask mode too', () => {
    const rules = (allow: string[], deny: string[]) => session({ cliRules: { allow, deny } });
    for (const oneShot of [false, true])
      expect(startupNotices(rules(['web_search'], ['web_search']), { oneShot, mcp: [] })).toEqual([
        ['The same rule is in --allow and --deny, so quail goes by --deny.', 'warn'],
      ]);
    const many = rules(
      ['read_file', 'run_command(npm test*)', 'web_search'],
      ['web_search', 'run_command( npm test* )', 'edit_file'],
    );
    expect(startupNotices(many, { mcp: [] })).toEqual([
      ['The same rules are in --allow (rules 2 and 3) and --deny, so quail goes by --deny.', 'warn'],
    ]);
    // A rule within a wider one is how the two are meant to be used together.
    expect(startupNotices(rules(['run_command(git *)'], ['run_command(git push*)']), { mcp: [] })).toEqual([]);
  });

  it('says that -c found nothing to continue', () => {
    const nothingToContinue = 'There is no conversation to continue in this folder, so this is a new one.';
    expect(startupNotices(session(), { mcp: [], nothingToContinue })).toEqual([[nothingToContinue, 'info']]);
  });

  it('says that a rule of --allow doesn’t apply, in ask mode too', () => {
    for (const oneShot of [false, true]) {
      const s = session({ cliRules: { allow: ['fake rule'], deny: [] } });
      const said = [expect.stringMatching(/^--allow has a rule quail can't use, so it doesn't apply/), 'warn'];
      expect(startupNotices(s, { oneShot, mcp: [] })).toEqual([said]);
    }
  });
});
