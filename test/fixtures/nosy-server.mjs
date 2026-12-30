// A program that says on one line of JSON what it could do, for the tests of what an MCP server may (test/mcp-stdio.test.ts).
// Its arguments are a file to read and a folder to write in. It tries each itself and through a shell, then waits.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [file, folder] = process.argv.slice(2);

const outcome = (attempt) => {
  try {
    return attempt();
  } catch (e) {
    return e.code;
  }
};
const inShell = (command, ...args) => spawnSync('/bin/sh', ['-c', command, 'sh', ...args], { encoding: 'utf8' });
const written = (path) => {
  writeFileSync(path, 'nosy\n');
  return 'written';
};

const tried = {
  read: outcome(() => readFileSync(file, 'utf8').trim()),
  write: outcome(() => written(join(folder, 'itself'))),
  shellRead: inShell('cat "$1"', file).stdout.trim() || 'refused',
  shellWrite: inShell('echo nosy > "$1/shell"', folder).status === 0 ? 'written' : 'refused',
};
process.stdout.write(`${JSON.stringify(tried)}\n`);
setInterval(() => {}, 1000);
process.stdin.on('end', () => process.exit(0)).resume();
