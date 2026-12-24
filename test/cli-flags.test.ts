import { describe, expect, it } from 'vitest';
import { parseCliArgs, UsageError } from '../src/cli/args';
import { refuseUnreadFlags } from '../src/cli/flags';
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

  it('lets through every flag a subcommand reads', () => {
    expect(() => check('serve', '4541', '--auto', '--token', 'x')).not.toThrow();
    expect(() => check('serve', '--port', '4541')).not.toThrow();
    expect(() =>
      check('web', '--host', '0.0.0.0', '--port', '8080', '--origin', 'https://quail.example'),
    ).not.toThrow();
    expect(() => check('web', 'enroll')).not.toThrow();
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
