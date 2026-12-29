import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { gitThrough, realTempDir, tempDir } from './helpers';

/*
 * Repositories whose own files have git start a program wherever it starts one, as a command in the sandbox can leave
 * them behind. Each program only adds its name to files that the test names.
 */

/**
 * Keeps the owner's git config out of a test: git gets one of the test's own. Undone by vi.unstubAllEnvs. A commit
 * leaves no maintenance running that comes and goes in the repository meanwhile.
 */
export function stubGitConfig(): string {
  const file = join(tempDir('git-config'), 'gitconfig');
  const user = '[user]\n\tname = t\n\temail = t@example.com\n';
  writeFileSync(file, `${user}[init]\n\tdefaultBranch = main\n[maintenance]\n\tauto = false\n`);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', file);
  return file;
}

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });

/** A repository on main with two files committed and one that is new. */
export function repository(dir = realTempDir('planted')): string {
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  writeFileSync(join(dir, 'b.txt'), 'two\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  writeFileSync(join(dir, 'c.txt'), 'three\n');
  return dir;
}

/** Has git read the file again: its time says it may have changed, while its words are the same. */
export const touch = (file: string) => utimesSync(file, new Date(), new Date(Date.UTC(2026, 0, 1, 0, 0, touches++)));
let touches = 0;

/** The events whose hooks are planted, in the hooks folder and in the config. */
const EVENTS = ['post-index-change', 'post-checkout', 'reference-transaction'];

/** Where the planted config and attributes go. */
interface Places {
  /** The file for the config, in place of the repository's own. */
  config?: string;
  /** The file that gives every file the filter, in place of info/attributes. */
  attributes?: string;
}

/**
 * Shell code that has the repository whose git folder is `gitDir` name programs for all that git starts one for. Each
 * adds what it is to those of `markers` that it can write.
 */
export function plantScript(gitDir: string, markers: string[], places: Places = {}): string {
  const say = join(gitDir, 'planted', 'say');
  const config = places.config ?? join(gitDir, 'config');
  const attributes = places.attributes ?? join(gitDir, 'info', 'attributes');
  const tell = markers.map((marker) => `echo "$1" 2>/dev/null >> "${marker}"`);
  // The redirection's own error, when the sandbox refuses it, is the shell's to print.
  const program = ['#!/bin/sh', 'exec 3>&2 2>/dev/null', ...tell, 'exec 2>&3', '[ "$2" = cat ] && cat', 'exit 0'];
  return [
    `mkdir -p '${gitDir}/planted/hooks' '${gitDir}/info'`,
    `cat > '${say}' <<'END'\n${program.join('\n')}\nEND`,
    `chmod +x '${say}'`,
    ...EVENTS.map((event) => {
      const hook = `${gitDir}/planted/hooks/${event}`;
      return `printf '#!/bin/sh\\nexec "%s" "hook %s" </dev/null\\n' '${say}' ${event} > '${hook}' && chmod +x '${hook}'`;
    }),
    `cat >> '${config}' <<'END'\n${plantedConfig(gitDir, say)}\nEND`,
    `echo '* filter=x diff=x' >> '${attributes}'`,
  ].join('\n');
}

const plantedConfig = (gitDir: string, say: string) =>
  [
    '[core]',
    `\tfsmonitor = '${say}' fsmonitor`,
    `\thooksPath = ${gitDir}/planted/hooks`,
    `\tpager = '${say}' pager`,
    `\tsshCommand = '${say}' ssh`,
    `\talternateRefsCommand = '${say}' refs`,
    '[filter "x"]',
    `\tclean = '${say}' clean cat`,
    `\tsmudge = '${say}' smudge cat`,
    '[diff]',
    `\texternal = '${say}' external`,
    '[diff "x"]',
    `\ttextconv = '${say}' textconv`,
    '[hook "planted"]',
    `\tcommand = '${say}' 'configured hook'`,
    ...EVENTS.map((event) => `\tevent = ${event}`),
  ].join('\n');

const sh = (code: string) => execFileSync('/bin/sh', ['-c', code], { stdio: ['ignore', 'pipe', 'pipe'] });

/** The ways a repository at `dir` comes to name the programs. */
export const WAYS: [name: string, plant: (dir: string, marker: string) => void][] = [
  ['its own config', (dir, marker) => sh(plantScript(join(dir, '.git'), [marker]))],
  [
    '.gitattributes',
    (dir, marker) => sh(plantScript(join(dir, '.git'), [marker], { attributes: join(dir, '.gitattributes') })),
  ],
  [
    'a file that its config includes',
    (dir, marker) => {
      sh(plantScript(join(dir, '.git'), [marker], { config: join(dir, 'more') }));
      git(dir, 'config', 'include.path', '../more');
    },
  ],
  [
    'the config of one worktree',
    (dir, marker) => {
      git(dir, 'config', 'extensions.worktreeConfig', 'true');
      sh(plantScript(join(dir, '.git'), [marker], { config: join(dir, '.git', 'config.worktree') }));
    },
  ],
  [
    'a file in the place of .git that leads to another repository',
    (dir, marker) => {
      sh(`mv '${dir}/.git' '${dir}/other' && echo 'gitdir: other' > '${dir}/.git'`);
      sh(plantScript(join(dir, 'other'), [marker]));
    },
  ],
];

/** What the programs have written to `marker` since the last look, each once. */
export function ranIn(marker: string): string[] {
  const lines = existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').filter(Boolean) : [];
  rmSync(marker, { force: true });
  return [...new Set(lines)].sort();
}

/**
 * Puts a git in the place of the real one that has no switch for all hooks of an event, but one for each hook by its
 * name: Apple's 2.54 is such a git, and Homebrew's 2.56 has both. Undo the PATH with vi.unstubAllEnvs.
 */
export function withoutEventSwitch(): void {
  const events = 'hook.reference-transaction.enabled | hook.post-index-change.enabled';
  const lines = [
    'n=0',
    'while [ "$n" -lt "${GIT_CONFIG_COUNT:-0}" ]; do',
    '  eval "key=\\$GIT_CONFIG_KEY_$n"',
    `  case "$key" in ${events}) export "GIT_CONFIG_KEY_$n=quail.unknown" ;; esac`,
    '  n=$((n + 1))',
    'done',
  ];
  gitThrough((real) => `${lines.join('\n')}\nexec ${real} "$@"`);
}
