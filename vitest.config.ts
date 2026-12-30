import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only this checkout's tests: agent worktrees under .claude/worktrees are full copies of the repo.
    include: ['test/**/*.test.ts'],
    // Every test file gets a temp HOME and temp quail directories. `npm test` on a Mac also refuses writes to the real
    // ones (scripts/run-tests.mjs); any other run fails at its end if they changed.
    setupFiles: ['test/setup.ts'],
    globalSetup: ['test/global-setup.ts'],
  },
});
