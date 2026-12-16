import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { cmdJobs } from '../src/interaction/slash/general';
import { jobsTool, killJobsIn, runningJobs, startJob } from '../src/tools/shell';

const cwd = mkdtempSync(join(tmpdir(), 'jobs-slash-'));
afterAll(() => killJobsIn(cwd));

it('/jobs says a server whose output is redirected is still running', async () => {
  vi.stubEnv('SHELL', '/bin/sh');
  startJob('sleep 20 > server.log 2>&1 &', cwd, false);
  await new Promise((r) => setTimeout(r, 500));
  expect(runningJobs(cwd)).toHaveLength(1);
  const tool = await jobsTool.run({ action: 'list' }, { cwd } as never);
  expect(typeof tool === 'string' ? tool : tool.output).toContain('running');
  const said: string[] = [];
  const host = { session: () => ({ cwd }), say: (s: string) => said.push(s), notice: () => {} };
  cmdJobs({ rest: [], host } as never);
  expect(said.join()).toContain('running');
});
