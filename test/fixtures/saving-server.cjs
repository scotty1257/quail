// An MCP server, as far as its end goes: it saves for a second on its first SIGTERM and ends at once on a second, as
// Node does by itself. In its folder it writes the number of its process group to `pgid`, a line to `told` for each
// SIGTERM, and `saved` once it has saved. With STUBBORN=1 it only counts, and never ends by itself.
const { appendFileSync, writeFileSync } = require('node:fs');

const told = () => appendFileSync('told', 'SIGTERM\n');
if (process.env.STUBBORN) process.on('SIGTERM', told);
else {
  process.once('SIGTERM', () => {
    told();
    process.once('SIGTERM', () => {
      told();
      process.exit(1);
    });
    setTimeout(() => {
      writeFileSync('saved', '');
      process.exit();
    }, 1000);
  });
}
setInterval(() => {}, 1000);
writeFileSync('pgid', `${process.env.LAUNCHER ?? process.pid}\n`);
