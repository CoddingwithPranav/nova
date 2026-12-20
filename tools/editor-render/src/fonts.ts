import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The open-licence TTFs every renderer draws titles with (docs/editor.md,
 * Text): beside `dist/` in the package, like `remotion/`, so a deployed image
 * carries them. `TEXT_FONTS` in `shared` names each file.
 */
export const FONTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../fonts');
