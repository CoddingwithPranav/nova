export * from './executable.js';
export * from './pool.js';
export * from './render.js';

/**
 * Re-exported so a tool can type a page without depending on Playwright.
 *
 * The dependency rule keeps browser internals behind this package, the same
 * way storage internals stay behind `StorageAdapter` — a tool sees the handle,
 * not the engine driving it.
 */
export type { Page } from 'playwright-core';
