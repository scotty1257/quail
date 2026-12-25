import { describe, expect, it } from 'vitest';
import { plainKeys, startKeyReports } from '../src/ui/keyreports';
import { KIND, KittyTerminal } from './kitty-terminal';

/*
 * What kitty 0.51 sends for each key, by its own encoder: before, with only "disambiguate escape codes" on; now, with
 * event types and all keys as escape codes; and the repeat of the same key now. A release sent nothing before.
 */
const KEYS: [name: string, before: string, now: string, repeat: string, release: string][] = [
  ['y', 'y', '\x1b[121;;121u', '\x1b[121;1:2;121u', '\x1b[121;1:3;121u'],
  ['shift+y', 'Y', '\x1b[121;2;89u', '\x1b[121;2:2;89u', '\x1b[121;2:3;89u'],
  ['y with caps lock', 'Y', '\x1b[121;65;89u', '\x1b[121;65:2;89u', '\x1b[121;65:3;89u'],
  ['space', ' ', '\x1b[32;;32u', '\x1b[32;1:2;32u', '\x1b[32;1:3;32u'],
  ['option+l on a German keyboard', '@', '\x1b[108;3;64u', '\x1b[108;3:2;64u', '\x1b[108;3:3;64u'],
  ['option+a', 'å', '\x1b[97;3;229u', '\x1b[97;3:2;229u', '\x1b[97;3:3;229u'],
  ['option+b as alt', '\x1b[98;3u', '\x1b[98;3u', '\x1b[98;3:2u', '\x1b[98;3:3u'],
  ['text of an input method', '日本', '\x1b[0;;26085:26412u', '', ''],
  ['a letter without its text', 'y', '\x1b[121u', '\x1b[121;1:2u', '\x1b[121;1:3u'],
  ['5 on the keypad', '5', '\x1b[57404;;53u', '\x1b[57404;1:2;53u', '\x1b[57404;1:3;53u'],
  ['Enter', '\r', '\x1b[13u', '\x1b[13;1:2u', '\x1b[13;1:3u'],
  ['Enter with caps lock', '\r', '\x1b[13;65u', '\x1b[13;65:2u', '\x1b[13;65:3u'],
  ['shift+Enter', '\x1b[13;2u', '\x1b[13;2u', '\x1b[13;2:2u', '\x1b[13;2:3u'],
  ['Tab', '\t', '\x1b[9u', '\x1b[9;1:2u', '\x1b[9;1:3u'],
  ['shift+Tab', '\x1b[9;2u', '\x1b[9;2u', '\x1b[9;2:2u', '\x1b[9;2:3u'],
  ['Backspace', '\x7f', '\x1b[127u', '\x1b[127;1:2u', '\x1b[127;1:3u'],
  ['Escape', '\x1b[27u', '\x1b[27u', '\x1b[27;1:2u', '\x1b[27;1:3u'],
  ['ctrl+c', '\x1b[99;5u', '\x1b[99;5u', '\x1b[99;5:2u', '\x1b[99;5:3u'],
  ['up', '\x1b[A', '\x1b[A', '\x1b[1;1:2A', '\x1b[1;1:3A'],
  ['shift+up', '\x1b[1;2A', '\x1b[1;2A', '\x1b[1;2:2A', '\x1b[1;2:3A'],
  ['Page Up', '\x1b[5~', '\x1b[5~', '\x1b[5;1:2~', '\x1b[5;1:3~'],
  ['shift alone', '', '\x1b[57441;2u', '\x1b[57441;2:2u', '\x1b[57441;2:3u'],
  ['command alone', '', '\x1b[57444;9u', '\x1b[57444;9:2u', '\x1b[57444;9:3u'],
  ['caps lock', '', '\x1b[57358u', '\x1b[57358;1:2u', '\x1b[57358;1:3u'],
];

describe('plainKeys', () => {
  it.each(KEYS)(
    'gives %s as it came before the terminal reported every key',
    (_name, before, now, _repeat, release) => {
      expect(plainKeys(now)).toBe(before);
      expect(plainKeys(release)).toBe('');
    },
  );

  it('leaves a repeat marked, with what the key types', () => {
    const repeats = KEYS.map(([name, , , repeat]) => [name, plainKeys(repeat)]);
    expect(Object.fromEntries(repeats)).toMatchObject({
      y: '\x1b[121;1:2;121u',
      'shift+y': '\x1b[89;2:2;89u',
      'option+l on a German keyboard': '\x1b[64;1:2;64u',
      Enter: '\x1b[13;1:2u',
      up: '\x1b[1;1:2A',
      'shift alone': '',
    });
  });

  it('gives keys that came in one read, and what is not a report, in their order', () => {
    expect(plainKeys('\x1b[104;;104u\x1b[104;1:3;104u\x1b[105;;105u\x1b[13u')).toBe('hi\r');
    const others = '\x1b[200~pasted\n\x1b[201~\x1b[<64;10;5M\x1b[12;40R\x1b[I\x1bb\x1b plain é';
    expect(plainKeys(others)).toBe(others);
  });

  it('leaves out what is no character, instead of failing', () => {
    expect(plainKeys('a\x1b[97;;4294967295:7:98ub\x1b[99999999uc')).toBe('abb\x1b[99999999uc');
  });

  // With the shifted character in place of the text, as in a box whose keys only answer.
  it.each([
    ['y', '\x1b[121u', 'y'],
    ['shift+y', '\x1b[121:89;2u', 'Y'],
    ['shift+y held', '\x1b[121:89;2:2u', '\x1b[89;2:2;89u'],
    ['shift+1', '\x1b[49:33;2u', '!'],
    ['ctrl+shift+y', '\x1b[121:89;6u', '\x1b[121;6u'],
    ['caps lock and y', '\x1b[121;65u', 'Y'],
    ['1 on the number pad', '\x1b[57400u', '1'],
    ['1 on the number pad with num lock', '\x1b[57400;129u', '1'],
  ])('reads %s without its text', (_name, now, before) => {
    expect(plainKeys(now)).toBe(before);
  });

  // VS Code 1.151 sends a key's text also when it types none.
  it.each([
    ['command+a', '\x1b[97;9;97u', '\x1b[97;9u'],
    ['command+shift+a', '\x1b[97;10;65u', '\x1b[97;10u'],
    ['option+b as alt', '\x1b[98;3;98u', '\x1b[98;3u'],
    ['option+shift+b as alt', '\x1b[98;4;66u', '\x1b[98;4u'],
  ])('types nothing for %s, whose text comes along in VS Code', (_name, now, before) => {
    expect(plainKeys(now)).toBe(before);
  });
});

describe('startKeyReports', () => {
  /** A terminal that answers in its own way when it is asked. */
  function answering(answers: (reply: (text: string) => void) => void) {
    const { stdin, stdout } = new KittyTerminal(false);
    stdout.write = (() => {
      answers((text) => stdin.push(text));
      return true;
    }) as typeof stdout.write;
    return { stdin, stdout };
  }
  const KNOWN = '\x1b[?0u';
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('believes a terminal that says so, also when its answers come in pieces', async () => {
    const known = new KittyTerminal();
    expect(await startKeyReports(known.stdin, known.stdout)).toBe(true);
    const inPieces = answering((reply) => {
      for (const [n, piece] of ['\x1b[', '?0u\x1b[?6', '2c'].entries()) setTimeout(() => reply(piece), 10 * n);
    });
    expect(await startKeyReports(inPieces.stdin, inPieces.stdout)).toBe(true);
  });

  it('asks the same terminal only once', async () => {
    const t = new KittyTerminal();
    await startKeyReports(t.stdin, t.stdout);
    t.standStill();
    expect(await startKeyReports(t.stdin, t.stdout, 20)).toBe(true);
  });

  it('does not wait for one that only says what kind it is, as Terminal.app and tmux do', async () => {
    const { stdin, stdout } = answering((reply) => reply(KIND));
    const forEver = 2 ** 30;
    expect(await startKeyReports(stdin, stdout, forEver)).toBe(false);
  });

  it('gives up on one that never answers', async () => {
    const { stdin, stdout } = answering(() => {});
    expect(await startKeyReports(stdin, stdout, 20)).toBe(false);
  });

  it('hears an answer that was there in time, though quail stood still until the time was up', async () => {
    const { stdin, stdout } = answering((reply) => void setImmediate(() => reply(`${KNOWN}hi${KIND}`)));
    const answer = startKeyReports(stdin, stdout, 20);
    const until = performance.now() + 60;
    while (performance.now() < until);
    expect(await answer).toBe(true);
    await wait(20);
    // What was typed meanwhile is given back once.
    let typed = '';
    for (let piece = stdin.read(); piece; piece = stdin.read()) typed += piece;
    expect(typed).toBe('hi');
  });
});
