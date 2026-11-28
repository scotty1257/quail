import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only this checkout's tests: agent worktrees under .claude/worktrees are full copies of the repo.
    include: ['test/**/*.test.ts'],
    // Every test file gets a temp HOME and temp quail directories; the run fails if the real ones changed.
    setupFiles: ['test/setup.ts'],
    globalSetup: ['test/global-setup.ts'],
  },
});
