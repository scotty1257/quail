import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only this checkout's tests: agent worktrees under .claude/worktrees are full copies of the repo.
    include: ['test/**/*.test.ts'],
  },
});
