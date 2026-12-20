/**
 * The splash and adaptive-icon background.
 *
 * Plain CommonJS because `app.config.js` requires it at config time, before
 * any TypeScript (or `@homelab/shared`'s ESM build) can be loaded. It is the
 * default theme's `ink` — `splashColors.test.ts` holds it to that, so a
 * palette change in `shared` cannot leave the splash a different colour.
 */
module.exports = { BG_BASE: '#0a0e14' };
