import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      reporter: ['text'],
      // Just below current coverage. Raise these as tests are added.
      thresholds: { statements: 93, branches: 87, functions: 87, lines: 93 },
    },
  },
});
