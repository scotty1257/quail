import { PassThrough } from 'node:stream';
import chalk from 'chalk';
import { render } from 'ink';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { watchWrites } from './helpers';

/** A terminal Ink can read keys from and draw to. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 160;
  stdout.rows = 40;
  let all = '';
  watchWrites(stdout, (chunk) => {
    all += chunk;
  });
  return { stdin, stdout, text: () => all };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const request = (over: Partial<NonNullable<ApprovalRequest['sandboxBlocked']>> = {}): ApprovalRequest => ({
  tool: runCommandTool,
  label: 'npm install -g node-gyp',
  args: { command: 'npm install -g node-gyp' },
  risk: 'exec',
  reason: 'it would run outside the sandbox',
  sandboxBlocked: { path: '/opt/homebrew/lib/node_modules/node-gyp', prefix: 'npm install -g', ...over },
});

async function show(req: ApprovalRequest, auto = false) {
  const t = terminal();
  const answers: ApprovalAnswer[] = [];
  const app = render(createElement(Approval, { req, onAnswer: (a) => answers.push(a), autoAvailable: true, auto }), {
    stdin: t.stdin,
    stdout: t.stdout,
    debug: true,
    patchConsole: false,
  });
  await wait(50);
  return { ...t, answers, app };
}

describe('what the approval box shows of a call with no preview', () => {
  it('says how much of its arguments is left out, with the short ones first', async () => {
    const args = { body: 'x'.repeat(2000), close_all_others: true };
    const tool = { ...runCommandTool, name: 'tracker_create_issue' };
    const { text, app } = await show({ tool, label: 'acme/site', args, risk: 'network' });
    app.unmount();
    expect(text()).toContain('{"close_all_others":true,"body":"xxx');
    expect(text().replace(/[\s┃]+/g, ' ')).toMatch(/x… 1,7\d\d more characters not shown/);
  });
});

describe('why the approval box asks', () => {
  it('names auto mode only while it is on', async () => {
    const req = { ...request(), sandboxBlocked: undefined, reason: 'deletes files' };
    const off = await show(req);
    expect(off.text()).toContain('▲ Needs your OK: deletes files');
    expect(off.text()).not.toContain('even in auto mode');
    off.app.unmount();
    const on = await show(req, true);
    expect(on.text()).toContain('▲ Needs your OK even in auto mode: deletes files');
    on.app.unmount();
  });
});

describe('the rerun dialog', () => {
  it('says the sandbox blocked the command, where, and offers yes / always for the prefix / no', async () => {
    const { text, stdin, answers, app } = await show(request());
    const screen = text();
    expect(screen).toContain(
      'This command was blocked by the sandbox: it tried to write outside the project (/opt/homebrew/lib/node_modules/node-gyp). Run it again without the sandbox?',
    );
    expect(screen).toContain("2. Yes, and don't ask again for commands starting npm install -g this session");
    expect(screen).toContain('3. No, tell quail what to do instead');
    expect(screen).not.toContain('Edit the command first');
    await wait(400); // keys typed right after a dialog appears don't answer it
    stdin.write('2');
    await vi.waitFor(() => expect(answers).toEqual(['always']), 4000);
    app.unmount();
  });

  it('sets the prefix it would remember in italic, as the other answers set a command', async () => {
    const level = chalk.level;
    chalk.level = 3;
    try {
      const { text, app } = await show(request());
      expect(text()).toContain(`commands starting ${chalk.italic('npm install -g')} this session`);
      app.unmount();
    } finally {
      chalk.level = level;
    }
  });

  it('offers no "don\'t ask again" when the rerun would have the network after a taint', async () => {
    const { text, app } = await show(request({ prefix: undefined, network: 'this conversation read ~/.zshrc' }));
    expect(text()).toContain('It will have the network: this conversation read ~/.zshrc');
    expect(text()).not.toContain("don't ask again");
    app.unmount();
  });
});

describe('the approval box', () => {
  it('names the command in its standing answers, in italic', async () => {
    const level = chalk.level;
    chalk.level = 3;
    try {
      const { text, app } = await show({
        tool: runCommandTool,
        label: 'npm test',
        args: { command: 'npm test' },
        risk: 'exec',
        rule: 'run_command(npm test*)',
      });
      const screen = text();
      expect(screen).toContain(`don't ask again for ${chalk.italic('npm test')}`);
      expect(screen).toContain(`always allow ${chalk.italic('npm test')}`);
      app.unmount();
    } finally {
      chalk.level = level;
    }
  });
});
