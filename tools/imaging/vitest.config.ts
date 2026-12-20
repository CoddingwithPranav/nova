import { defineConfig } from 'vitest/config';
// The first trace loads vtracer's wasm, sharp and SVGO cold — seconds on a
// machine busy with the rest of the turbo run.
export default defineConfig({ test: { environment: 'node', include: ['src/**/*.test.ts'], testTimeout: 30_000 } });
