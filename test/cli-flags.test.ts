import { describe, expect, it } from 'vitest';
import { parseCliArgs, UsageError } from '../src/cli/args';
import { COMMANDS } from '../src/cli/commands';
import { refuseContradictions, refuseUnreadFlags } from '../src/cli/flags';
import { wholeNumber } from '../src/util/number';

const check = (...words: string[]) => refuseUnreadFlags(parseCliArgs(words));

describe('refuseUnreadFlags', () => {
  it('names the flag, and the ones the subcommand takes', () => {
    expect(() => check('serve', '--host', '0.0.0.0')).toThrow(UsageError);
    expect(() => check('serve', '--host', '0.0.0.0')).toThrow(
      "quail serve doesn't take --host. It takes --auto, --port, --token.",
    );
    expect(() => check('web', '--token', 'x')).toThrow(
      "quail web doesn't take --token. It takes --host, --origin, --port.",
    );
  });

  it('knows an action that takes fewer than its subcommand', () => {
    expect(() => check('web', 'enroll', '--origin', 'https://other.example')).toThrow(
      "quail web enroll doesn't take --origin: quail web does.",
    );
  });

  it('checks every subcommand', () => {
    // --allow is read by sessions alone, so each of the others must refuse it.
    for (const name of Object.keys(COMMANDS)) expect(() => check(name, '--allow', 'x'), name).toThrow(/doesn't take/);
  });

  it('checks a session and a bare prompt, whose words would otherwise lose the flag without a word', () => {
    expect(() => check('code', '--days', '3')).toThrow("quail code doesn't take --days. It takes --allow, ");
    expect(() => check('explain', 'this', '--tasks', 'x')).toThrow("quail doesn't take --tasks.");
    expect(() => check('explain', 'this', '-m', 'small', '--no-think', '-p', 'x')).not.toThrow();
    expect(() => check('code', '-c', '--plan', '--worktree=fix-it', '--auto')).not.toThrow();
    // They do nothing there, but a script that passes them everywhere keeps working.
    expect(() => check('chat', '--auto', '--inline', '-p', 'x')).not.toThrow();
    expect(() => check('ask', '--auto', 'why')).not.toThrow();
  });

  it('names the action that does take the flag', () => {
    expect(() => check('eval', '--metric', 'clean')).toThrow(
      "quail eval doesn't take --metric: quail eval compare does.",
    );
    expect(() => check('profile', '--ctx', '8192')).toThrow(
      "quail profile doesn't take --ctx: quail profile pin does.",
    );
    expect(() => check('models', '--refresh')).toThrow('quail models nvidia, quail models openrouter do.');
    expect(() => check('doctor', '--raw')).toThrow("quail doctor doesn't take --raw. It takes no options.");
  });

  it('lets through every flag a subcommand reads', () => {
    expect(() => check('serve', '4541', '--auto', '--token', 'x')).not.toThrow();
    expect(() => check('serve', '--port', '4541')).not.toThrow();
    expect(() =>
      check('web', '--host', '0.0.0.0', '--port', '8080', '--origin', 'https://quail.example'),
    ).not.toThrow();
    expect(() => check('web', 'enroll')).not.toThrow();
    for (const line of [
      'eval --models a,b --suite code --tasks x --runs 3 --record out',
      'eval compare a.json b.json --metric clean',
      'eval --suggest',
      'stats --days 3',
      'bench run -m small --fixtures dir --reasoning drop --tasks x --label a --out b',
      'bench verify --reasoning drop',
      'bench record --tasks x --record dir',
      'bench context --depths 8k --out b',
      'profile pin small --ctx 8192 --id a --kv q8_0 --parallel 1 --keep-alive 2h --reasoning drop --no-draft',
      'profile llama a --url http://127.0.0.1:8080 -m b',
      'pull owner/repo --vision',
      'setup openrouter --remove',
      'models nvidia --refresh',
      'cmd --raw -- list files',
    ])
      expect(() => check(...line.split(' ')), line).not.toThrow();
  });
});

describe('refuseContradictions', () => {
  const check = (...words: string[]) => refuseContradictions(parseCliArgs(words));

  it('names the two flags that cannot both hold, whichever came first', () => {
    expect(() => check('--think', '--no-think')).toThrow(UsageError);
    for (const line of ['--think --no-think', 'code --no-think --think', '-p hi --think --no-think'])
      expect(() => check(...line.split(' ')), line).toThrow(
        '--think and --no-think contradict each other. Give one of them.',
      );
    for (const line of ['-c -r 1a2b', 'code --resume 1a2b --continue'])
      expect(() => check(...line.split(' ')), line).toThrow(
        '--continue and --resume contradict each other. Give one of them.',
      );
  });

  it('lets through one of a pair, and flags that go together', () => {
    // Plan mode ends when the plan is approved, and auto mode is for the work after it.
    for (const line of ['--think', '--no-think -c', '-r 1a2b --think', 'code --plan --auto', '--allow a --deny a'])
      expect(() => check(...line.split(' ')), line).not.toThrow();
  });
});

describe('wholeNumber', () => {
  it('reads digits within the range, and nothing Number() would only guess at', () => {
    expect(wholeNumber('0', 0)).toBe(0);
    expect(wholeNumber('65535', 0, 65535)).toBe(65535);
    for (const bad of ['', ' ', '-1', '1.5', '1e3', '0x10', 'ten', '65536', undefined])
      expect(wholeNumber(bad, 0, 65535), String(bad)).toBeUndefined();
    expect(wholeNumber('0', 1)).toBeUndefined();
  });
});
