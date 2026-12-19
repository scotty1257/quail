import { load, save } from './db.js';

/**
 * A todo list saved in the file db.js names. createTodos() loads the saved list; ids count up from 1. Every method returns copies, so a caller can't
 * change a todo behind the list's back.
 */
export function createTodos() {
  const todos = load();
  let nextId = Math.max(0, ...todos.map((t) => t.id)) + 1;

  const find = (id) => {
    const todo = todos.find((t) => t.id === id);
    if (!todo) throw new Error(`no todo with id ${id}`);
    return todo;
  };

  return {
    /** Add a todo, not done yet, and return it. */
    add(text) {
      if (!text?.trim()) throw new Error('a todo needs some text');
      const todo = { id: nextId++, text: text.trim(), done: false };
      todos.push(todo);
      save(todos);
      return { ...todo };
    },

    /** Flip a todo between done and not done, and return it. */
    toggle(id) {
      const todo = find(id);
      todo.done = !todo.done;
      save(todos);
      return { ...todo };
    },

    /** Delete a todo. */
    remove(id) {
      todos.splice(todos.indexOf(find(id)), 1);
      save(todos);
    },

    /** Every todo, oldest first. */
    list() {
      return todos.map((t) => ({ ...t }));
    },
  };
}
