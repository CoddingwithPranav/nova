/**
 * Turning a model's answer into a page that is safe to store and render.
 * The helpers live in `@homelab/antigravity` now, beside the JSON reader, so
 * the product tools share them without depending on this tool.
 */
export { extractHtml, fileNameFor, selfContained, titleOf } from '@homelab/antigravity';
