// Stands in for a program that starts an MCP server and stays as its parent, as npx, npm exec and uv run do:
// launcher.mjs <way> <program> [args...]. The way says what it does on SIGTERM:
// forwards: passes it on, and ends once the server has. So do npx, npm exec and uv run.
// keeps: takes no notice of it and never passes it on.
// ends: ends at once without passing it on, as a shell script does.
import { spawn } from 'node:child_process';

const [way, program, ...args] = process.argv.slice(2);
if (way === 'forwards') process.on('SIGTERM', () => server.kill('SIGTERM'));
if (way === 'keeps') process.on('SIGTERM', () => {});
// The server can say which process group it is in: the launcher's own.
const env = { ...process.env, LAUNCHER: String(process.pid) };
const server = spawn(program, args, { stdio: 'inherit', env });
server.on('exit', (code) => process.exit(code ?? 1));
