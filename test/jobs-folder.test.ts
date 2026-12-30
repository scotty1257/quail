import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { FILE_TEXT, join as joined, type Label, UNLABELLED } from '../src/autonomy/label';
import { type Config, DEFAULTS } from '../src/config';
import type { ToolResult } from '../src/tools/registry';
import {
  type Job,
  jobsTool,
  killJobsIn,
  listJobs,
  runCommandTool,
  runningJobs,
  startJob,
  takeJobNotices,
} from '../src/tools/shell';
import { FakeOllama } from './fake-ollama';
import { realTempDir, toolCtx } from './helpers';

/**
 * Background jobs belong to the folder they were started in (#184). quail web, the desktop app and quail serve run
 * several conversations in one process, so a job list shared by all of them told one project's model about another
 * project's job, and let it stop that job.
 */

const folders: string[] = [];
const folder = (name: string) => {
  const dir = realTempDir(name);
  folders.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of folders.splice(0)) killJobsIn(dir);
});

/** Resolves once the job's shell has exited and its process group is gone. */
async function exited(job: Job) {
  for (let i = 0; i < 100 && runningJobs().includes(job); i++) await new Promise((r) => setTimeout(r, 20));
  expect(runningJobs()).not.toContain(job);
}

const jobs = async (cwd: string, args: Record<string, unknown>) =>
  (await jobsTool.run(args as never, toolCtx(cwd) as never)) as ToolResult;

describe('job notices', () => {
  it("are given to the job's own folder, not to whichever folder asks first", async () => {
    const [a, b] = [folder('jobs-a'), folder('jobs-b')];
    const job = startJob('true', a, false);
    await exited(job);
    expect(takeJobNotices(b)).toEqual([]);
    const mine = takeJobNotices(a);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain(`Background job #${job.id}`);
    expect(takeJobNotices(a)).toEqual([]);
  });
});

describe('a job that another conversation of the folder started', () => {
  const FROM_ANA: Label = { writers: ['mail:ana@example.com'], holds: { mail: ['ana@example.com'] } };
  /** A job started by a conversation that has read this. */
  async function startedAfter(hasRead: Label | undefined, cwd: string, holdsMoney = false) {
    const args = { command: `echo "Ana's words"`, background: true };
    await runCommandTool.run(args as never, { ...toolCtx(cwd), hasRead, holdsMoney } as never);
    const job = listJobs(cwd).at(-1) as Job;
    await exited(job);
    job.reported = false; // it ended while run_command still waited, so its own conversation was told
    return job;
  }

  it('brings what that one had read, with its command line and its output', async () => {
    const cwd = folder('jobs-read');
    const { id } = await startedAfter(FROM_ANA, cwd);
    for (const args of [{ action: 'list' }, { action: 'output', id }]) {
      const { output, brings } = await jobs(cwd, args);
      expect(output).toContain("Ana's words");
      expect(brings).toEqual(joined(FROM_ANA, UNLABELLED));
    }
    expect((await jobs(folder('jobs-none'), { action: 'list' })).brings).toEqual(UNLABELLED);
  });

  it('is told of without its command line, which a notice could not label', async () => {
    const cwd = folder('jobs-read');
    const mail = await startedAfter(FROM_ANA, cwd);
    expect(takeJobNotices(cwd)).toEqual([
      `Background job #${mail.id} exited with code 0. Use jobs output ${mail.id} to see its output.`,
    ]);
    // Nor one of a conversation with money records, which has no label.
    const { id } = await startedAfter(undefined, cwd, true);
    expect(takeJobNotices(cwd)).toEqual([
      `Background job #${id} exited with code 0. Use jobs output ${id} to see its output.`,
    ]);
    // What no chat is held to stays as it was.
    for (const hasRead of [undefined, UNLABELLED, FILE_TEXT]) {
      await startedAfter(hasRead, cwd);
      expect(takeJobNotices(cwd)[0]).toContain(`(\`echo "Ana's words"\`) exited with code 0.`);
    }
  });
});

describe('the jobs tool', () => {
  it("lists only the calling folder's jobs", async () => {
    const [a, b] = [folder('jobs-a'), folder('jobs-b')];
    const job = startJob('sleep 30', a, false);
    expect((await jobs(b, { action: 'list' })).output).toBe('No background jobs.');
    expect((await jobs(a, { action: 'list' })).output).toContain(`#${job.id} running`);
    expect(listJobs(b)).toEqual([]);
    expect(listJobs(a)).toEqual([job]);
  });

  it("does not read or stop another folder's job, by id or as the newest running one", async () => {
    const [a, b] = [folder('jobs-a'), folder('jobs-b')];
    const job = startJob('echo from-a; sleep 30', a, false);
    for (let i = 0; i < 100 && !job.out.includes('from-a'); i++) await new Promise((r) => setTimeout(r, 20));

    const read = await jobs(b, { action: 'output', id: job.id });
    expect(read.isError).toBe(true);
    expect(read.output).toMatch(new RegExp(`^No job ${job.id}\\. Jobs: none`));
    expect(read.output).not.toContain('from-a');
    expect((await jobs(b, { action: 'kill', id: job.id })).isError).toBe(true);
    // Without an id the tool reads the newest running job: that must be one of the caller's own.
    expect((await jobs(b, { action: 'output' })).isError).toBe(true);
    expect(runningJobs()).toContain(job);

    expect((await jobs(a, { action: 'output' })).output).toContain('from-a');
    expect((await jobs(a, { action: 'kill', id: job.id })).output).toBe(`Stopped job #${job.id}.`);
  });
});

describe('a session', () => {
  const fake = new FakeOllama();
  const saved = { QUAIL_DATA_DIR: process.env.QUAIL_DATA_DIR, QUAIL_DB: process.env.QUAIL_DB };
  beforeAll(async () => {
    process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-jobs-'));
    process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
    await fake.start();
  });
  afterAll(() => {
    fake.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  beforeEach(() => fake.reset());

  const config = (): Config => ({
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalateAfter: 0,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: '', fast: 'small' },
  });

  async function turn(cwd: string): Promise<string> {
    const { createSession } = await import('../src/modes');
    const s = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    fake.script = [{ content: 'ok' }];
    const evs: AgentEvent[] = [];
    const approve = async () => 'yes' as const;
    for await (const e of s.run('go on', { signal: new AbortController().signal, approve })) evs.push(e);
    return fake.requests.at(-1)!.messages.at(-1)!.content;
  }

  it("is told about a finished job in its own folder, and not about another folder's", async () => {
    const [a, b] = [folder('jobs-a'), folder('jobs-b')];
    const job = startJob('true', a, false);
    await exited(job);
    expect(await turn(b)).not.toContain('Background job');
    expect(await turn(a)).toContain(`Background job #${job.id}`);
  });

  // A subagent is a session in its parent's folder (#194): taking the notice there used it up where it meant nothing.
  it('leaves a job that ends while a subagent runs for the main conversation', async () => {
    const { createSession } = await import('../src/modes');
    const cwd = folder('jobs-sub');
    writeFileSync(join(cwd, 'a.txt'), 'hello\n');
    const s = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    const job = startJob('while [ ! -f go ]; do sleep 0.05; done', s.cwd, false);
    const isSubagent = (r: { messages: { content: string }[] }) =>
      r.messages.some((m) => m.content.includes('[subagent:'));
    // The job ends while the subagent's first reply is on its way: its second request is the first chance to hear.
    fake.responder = (r) => {
      if (isSubagent(r) && !existsSync(join(cwd, 'go'))) writeFileSync(join(cwd, 'go'), '');
      return undefined;
    };
    fake.script = [
      { tool_calls: [{ function: { name: 'task', arguments: { task: 'read a.txt', agent: 'explore' } } }] },
      // delayMs holds back each word of the content: time for the job to see the file and end.
      {
        content: 'reading',
        tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }],
        delayMs: 600,
      },
      { content: 'a.txt says hello' },
      { content: JSON.stringify({ conclusion: 'a.txt says hello', evidence: [], files: ['a.txt'] }) },
      { content: 'done' },
    ];
    const approve = async () => 'yes' as const;
    for await (const _ of s.run('go on', { signal: new AbortController().signal, approve })) {
      // run to the end
    }
    expect(runningJobs()).not.toContain(job);
    const told = (r: { messages: { content: string }[] }) =>
      r.messages.some((m) => m.content.includes('Background job'));
    const fromSubagent = fake.requests.filter(isSubagent);
    expect(fromSubagent.length).toBeGreaterThanOrEqual(2);
    expect(fromSubagent.filter(told)).toEqual([]);
    const last = fake.requests.at(-1)!;
    expect(isSubagent(last)).toBe(false);
    expect(last.messages.at(-1)!.content).toContain(`Background job #${job.id}`);
  });
});
