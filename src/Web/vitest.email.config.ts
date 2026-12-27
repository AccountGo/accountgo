import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    environment: 'jsdom',
    include: ['test-ui/**/*.test.tsx'],
    setupFiles: ['./test-ui/setup.ts'],
    testTimeout: 20000,
  },
});
