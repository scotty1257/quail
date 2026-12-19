import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** The file the todos live in: TODO_DB, or todos.json in the current directory. */
const dbPath = () => resolve(process.env.TODO_DB || 'todos.json');

/** The saved todos, or [] when nothing has been saved yet. */
export function load() {
  const path = dbPath();
  if (!existsSync(path)) return [];
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`can't read the todos in ${path}: ${e.message}`);
  }
}

/** Write the whole list to the file. */
export function save(todos) {
  writeFileSync(dbPath(), `${JSON.stringify(todos, null, 2)}\n`);
}
