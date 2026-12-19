import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandLabel } from '../../../src/ui/transcript/label.js';

test('a command that fits is shown as it is', () => {
  assert.deepEqual(commandLabel('ls -la', 20), ['ls -la']);
});

test('runs of whitespace become one space', () => {
  assert.deepEqual(commandLabel('  git   status ', 20), ['git status']);
});

test('a long command wraps at spaces', () => {
  assert.deepEqual(commandLabel('npm run build -- --watch', 10), ['npm run', 'build --', '--watch']);
});
