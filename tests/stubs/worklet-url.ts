/**
 * Stub for the `./pcm-capture.worklet.ts?worker&url` module.
 *
 * That import is a bundler-specific feature: outside a Vite build the
 * `?worker&url` suffix can't be resolved, and without this alias
 * (vitest.config.ts) `capture.ts` wouldn't be importable in tests at all. The
 * value is the URL that `startCapture` passes to `addModule` on the
 * production branch: tests assert on this exact string to tell the DEV
 * branch apart from the build one.
 */
export default '/assets/pcm-capture.worklet-BUILT.js';
