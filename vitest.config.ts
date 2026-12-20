import { defineConfig } from 'vitest/config';

// Unit tests only; the browser test in e2e/ runs with Playwright.
export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });
