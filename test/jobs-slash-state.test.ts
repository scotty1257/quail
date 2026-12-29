import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { marked, type Token, type Tokens } from 'marked';
import { afterAll, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { cmdJobs, cmdPermissions } from '../src/interaction/slash/general';
import { jobsTool, killJobsIn, runningJobs, startJob } from '../src/tools/shell';
import { toolCtx } from './helpers';

const cwd = mkdtempSync(join(tmpdir(), 'jobs-slash-'));
afterAll(() => killJobsIn(cwd));

it('/jobs says a server whose output is redirected is still running', async () => {
  vi.stubEnv('SHELL', '/bin/sh');
  startJob('sleep 20 > server.log 2>&1 &', cwd, false);
  await new Promise((r) => setTimeout(r, 500));
  expect(runningJobs(cwd)).toHaveLength(1);
  const tool = await jobsTool.run({ action: 'list' }, toolCtx(cwd));
  expect(typeof tool === 'string' ? tool : tool.output).toContain('running');
  const said: string[] = [];
  const host = { session: () => ({ cwd }), say: (s: string) => said.push(s), notice: () => {} };
  cmdJobs({ rest: [], host } as never);
  expect(said.join()).toContain('running');
});

it('/jobs shows a command and its output as code, whatever is in them', async () => {
  vi.stubEnv('SHELL', '/bin/sh');
  const folder = mkdtempSync(join(tmpdir(), 'jobs-slash-'));
  const command = "echo '```'; echo '`a` ![b](https://other.test/b.png)'\nsleep 20";
  const { id } = startJob(command, folder, false);
  try {
    const said: string[] = [];
    const host = { session: () => ({ cwd: folder }), say: (s: string) => said.push(s), notice: () => {} };
    await vi.waitFor(() => {
      cmdJobs({ rest: [String(id)], host } as never);
      expect(said.at(-1)).toContain('b.png)\n`');
    });
    const [line, , output, ...rest] = marked.lexer(said.at(-1) ?? '');
    expect(rest).toEqual([]);
    expect(codeIn(line)).toEqual([command.replace('\n', '\\n')]);
    expect(output).toMatchObject({ type: 'code', text: '```\n`a` ![b](https://other.test/b.png)' });
    cmdJobs({ rest: [], host } as never);
    const list = marked.lexer(said.at(-1) ?? '').at(-1) as Tokens.List;
    expect(list.items).toHaveLength(1);
    expect(codeIn(list.items[0].tokens[0])).toEqual([`#${id}`, command.replace('\n', '\\n')]);
  } finally {
    killJobsIn(folder);
  }
});

/** The code spans in a block, and nothing else in it is markup but bold. */
function codeIn(block: Token): string[] {
  const { tokens } = block as Tokens.Paragraph;
  expect(tokens.map((t) => t.type).filter((type) => !['text', 'strong', 'codespan'].includes(type))).toEqual([]);
  return tokens.filter((t) => t.type === 'codespan').map((t) => (t as Tokens.Codespan).text);
}

it('/permissions shows each rule, check and hook as code on a line of its own, whatever is in it', () => {
  const command = "echo '`a`'\n- allow: `b`";
  const said: string[] = [];
  const settings = {
    rules: { allow: [command], ask: [command], deny: [command] },
    checks: { afterEdit: command, verify: command, maxRounds: 2 },
    hooks: [{ event: 'Stop', command }],
  };
  cmdPermissions({
    host: { session: () => ({ config: DEFAULTS, settings }), say: (s: string) => said.push(s) },
  } as never);
  const shown = command.replace('\n', '\\n');
  const lists = marked.lexer(said[0]).filter((t) => t.type === 'list') as Tokens.List[];
  expect(lists.map((list) => list.items.length)).toEqual([3, 2, 1]);
  const spans = lists.flatMap((list) => list.items.flatMap((item) => codeIn(item.tokens[0])));
  expect(spans.filter((span) => span !== shown)).toEqual([]);
  expect(spans).toHaveLength(6);
});
