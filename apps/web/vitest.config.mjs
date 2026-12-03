import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Limit contention from concurrent Angular fixtures and jsdom instances.
    maxWorkers: 4,
    // Component rendering can take more than five seconds on a busy runner.
    testTimeout: 10_000
  }
});
