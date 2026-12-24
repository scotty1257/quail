import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { apiDocsTool, locate } from '../src/tools/code';
import { splitLineSuffix } from '../src/tools/fs';
import type { ToolResult } from '../src/tools/registry';
import { jobsTool, killJobsIn, runningJobs, startJob } from '../src/tools/shell';
import { webSearchTool } from '../src/tools/web';
import { realTempDir, toolCtx } from './helpers';

/**
 * Models that fill in every parameter of a tool send 0 or -1 for the numbers they don't use. #318 and #319 fixed that
 * for run_command and plan; these are the other tools where a number counted from 1 was read as sent.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('jobs id', () => {
  const jobs = async (cwd: string, args: { action: 'output' | 'kill'; id?: number }) =>
    (await jobsTool.run(args, toolCtx(cwd))) as ToolResult;

  it.each([0, -1])('output with %d reads the newest running job, as leaving it out does', async (id) => {
    const cwd = realTempDir('zero-jobs');
    const job = startJob('echo ready; sleep 30', cwd, false);
    try {
      await vi.waitFor(() => expect(job.out).toContain('ready'));
      expect((await jobs(cwd, { action: 'output', id })).output).toContain('ready');
    } finally {
      killJobsIn(cwd);
    }
  });

  // A folder's jobs are shared by its conversations, so a guess could stop a job this model never started.
  it.each([0, -1, undefined])('kill with %s is refused, names the missing argument and stops nothing', async (id) => {
    const cwd = realTempDir('zero-jobs');
    const [first, second] = [startJob('sleep 30', cwd, false), startJob('sleep 30', cwd, false)];
    try {
      const r = await jobs(cwd, { action: 'kill', id });
      expect(r.isError).toBe(true);
      expect(r.output).toBe(`id is required to kill a job. Jobs: #${first.id}, #${second.id}`);
      expect(runningJobs(cwd)).toEqual([first, second]);
    } finally {
      killJobsIn(cwd);
    }
  });

  it('names a job number that is not there, for a kill as for output', async () => {
    const cwd = realTempDir('zero-jobs');
    for (const action of ['kill', 'output'] as const)
      expect((await jobs(cwd, { action, id: 9999 })).output).toBe('No job 9999. Jobs: none');
  });

  it.each([0, -1, undefined])(
    'output with %s says that no job is running, and which argument reads one that ended',
    async (id) => {
      const cwd = realTempDir('zero-jobs');
      const job = startJob('true', cwd, false);
      try {
        await vi.waitFor(() => expect(runningJobs(cwd)).toEqual([]));
        const r = await jobs(cwd, { action: 'output', id });
        expect(r.isError).toBe(true);
        expect(r.output).toBe(`No job is running. id is required to read one that ended. Jobs: #${job.id}`);
      } finally {
        killJobsIn(cwd);
      }
    },
  );
});

describe('read_file offset', () => {
  it.each([0, -1])('%d beside a path:line location still reads around that line', (offset) => {
    expect(splitLineSuffix({ path: 'a.ts:42', offset })).toEqual({ path: 'a.ts', offset: 32 });
  });
});

describe('api_docs limit', () => {
  it.each([0, -1])('%d still finds what is there', async (limit) => {
    const cwd = realTempDir('zero-apidocs');
    const file = join(cwd, 'docs', 'api.md');
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(file, '## Widget.Spin\nSpins the widget.\n');
    const ctx = toolCtx(cwd, { ...structuredClone(DEFAULTS), apiDocs: { paths: [file], auto: true } });
    const r = (await apiDocsTool.run({ query: 'Widget.Spin', limit }, ctx)) as ToolResult;
    expect(r.output).toContain('Spins the widget.');
  });
});

describe('web_search max_results', () => {
  it.each([
    [0, '5'],
    [-1, '5'],
    [2.5, '3'],
    [0.5, '1'],
    [50, '10'],
    [3, '3'],
  ])('%d asks the provider for %s', async (max_results, count) => {
    vi.stubEnv('BRAVE_API_KEY', 'test-key');
    const fetched = vi.fn(async (_url: string | URL | Request) => Response.json({ web: { results: [] } }));
    vi.stubGlobal('fetch', fetched);
    const config = structuredClone(DEFAULTS);
    config.web.provider = 'brave';
    await webSearchTool.run({ query: 'quail', max_results }, toolCtx(realTempDir('zero-search'), config));
    expect(new URL(String(fetched.mock.calls[0][0])).searchParams.get('count')).toBe(count);
  });
});

describe('code_nav line', () => {
  it.each([0, -1])('%d is no line, so the qualified name is still preferred', (line) => {
    const lines = ['run();', 'const s = Session.run();'];
    expect(locate(lines, 'Session.run', line)).toEqual({ line: 1, character: 18 });
  });
});
