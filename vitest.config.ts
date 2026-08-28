import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * `capture.ts` imports the worklet as `./pcm-capture.worklet.ts?worker&url`.
 * The bundler resolves that suffix in a real build; under vitest the module
 * has to be stubbed out, or the import fails before any test even runs.
 */
const workletUrlStub = fileURLToPath(new URL('./tests/stubs/worklet-url.ts', import.meta.url));

export default defineConfig({
  worker: { format: 'es' },
  resolve: {
    alias: [{ find: /\.\/pcm-capture\.worklet\.ts\?worker&url$/, replacement: workletUrlStub }],
  },
  test: {
    // Two projects, same environment configuration: the split is about intent,
    // not setup. `unit` isolates one module at a time with its dependencies
    // faked; `integration` runs several real modules together (segmenter +
    // queue + client + DOM) and fakes only the outer boundary — fetch,
    // getUserMedia, AudioContext.
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'jsdom',
          include: ['tests/unit/**/*.test.ts'],
          setupFiles: ['tests/setup/environment.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          environment: 'jsdom',
          include: ['tests/integration/**/*.test.ts'],
          setupFiles: ['tests/setup/environment.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      // `include` on its own also covers files that no test imports (vitest 4
      // no longer has the `all` flag): a new, never-tested module drags coverage
      // down instead of staying invisible.
      include: ['src/**/*.ts'],
      reporter: ['text', 'text-summary', 'lcov', 'cobertura', 'json-summary'],
      reportsDirectory: '.qodana/code-coverage',
      // The threshold is 100 on all four metrics and never lowered: see
      // docs/QUALITY-GATES.md. An unreachable branch gets deleted, not excluded.
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    },
  },
});
