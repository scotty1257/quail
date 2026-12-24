import { describe, expect, it } from 'vitest';
import { breaksBlocks } from '../src/tools/blocks';

const GOOD = 'def f(x):\n    a = 8\n    return a\n';

describe('breaksBlocks', () => {
  it.each([
    ['a line deeper than its block', 'def f(x):\n        a = 8\n    return a\n'],
    ['a dedent to an indent no block has', 'def f(x):\n    a = 8\n  return a\n'],
    ['a block without lines', 'def f(x):\nreturn 1\n'],
    ['a block without lines at the end', 'def f(x):\n    if x:  # why\n'],
    ['a line indented after one that opens no block', 'a = 8\n    return a\n'],
  ])('sees %s', (_, after) => {
    expect(breaksBlocks(GOOD, after)).toBe(true);
  });

  it.each([
    ['brackets', 'def f(\n  x,\n):\n    a = [\n8,\n            9]\n    return a[1:\n2]\n'],
    ['strings', 'def f(x):\n    """Say:\n  it\'s:\n"""\n    a = "it\'s ( # :"\n    return \'\\\'(\'\n'],
    ['comments and blank lines', 'def f(x):  # (\n# note:\n\n    a = 8\n  # "\n    return a\n'],
    ['a line that goes on after a backslash', 'def f(x):\n    a = 8 + \\\n  9\n    return a\n'],
    ['a block on one line', 'def f(x): return x\nfor i in y: print(i)\n'],
    ['tabs', 'def f(x):\n\tif x:\n\t\treturn 1\n\treturn 2\n'],
  ])('reads %s as Python does', (_, after) => {
    expect(breaksBlocks(GOOD, after)).toBe(false);
  });

  it('says nothing about a file whose blocks were wrong already', () => {
    expect(breaksBlocks('def f(x):\nreturn 1\n', 'def f(x):\nreturn 2\n')).toBe(false);
  });
});
