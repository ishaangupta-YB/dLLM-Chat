import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Live tests hit real E2B sandboxes and cost money; never part of `npm test`.
export default defineConfig({
  resolve: { alias: { '@': path.resolve(__dirname, '../..') } },
  test: { include: ['tests/live/**/*.live.test.ts'], environment: 'node', testTimeout: 600_000 },
});
