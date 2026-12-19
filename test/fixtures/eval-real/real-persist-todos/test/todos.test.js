import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { createTodos } from '../src/todos.js';

// Each test gets its own empty file, so no test sees another's todos or touches a real todos.json.
beforeEach(() => {
  process.env.TODO_DB = join(mkdtempSync(join(tmpdir(), 'todos-test-')), 'todos.json');
});

test('add returns the new todo, not done yet', () => {
  const todos = createTodos();
  assert.deepEqual(todos.add('buy milk'), { id: 1, text: 'buy milk', done: false });
  assert.deepEqual(todos.list(), [{ id: 1, text: 'buy milk', done: false }]);
});

test('ids count up from 1', () => {
  const todos = createTodos();
  todos.add('one');
  todos.add('two');
  assert.deepEqual(
    todos.list().map((t) => t.id),
    [1, 2],
  );
});

test('toggle flips done both ways', () => {
  const todos = createTodos();
  const { id } = todos.add('walk the dog');
  assert.equal(todos.toggle(id).done, true);
  assert.equal(todos.toggle(id).done, false);
});

test('remove deletes only that todo', () => {
  const todos = createTodos();
  todos.add('keep');
  const { id } = todos.add('drop');
  todos.remove(id);
  assert.deepEqual(
    todos.list().map((t) => t.text),
    ['keep'],
  );
});

test('an unknown id is an error', () => {
  assert.throws(() => createTodos().toggle(42), /no todo with id 42/);
});

test('a todo needs some text', () => {
  assert.throws(() => createTodos().add('   '), /needs some text/);
});
