'use client';

import { TEXT_FONTS } from '@homelab/shared';
import { API_URL } from '@/lib/api';

/** Where the API serves the title fonts — the same TTFs the export draws with. */
export const FONT_BASE = `${API_URL}/editor/fonts`;

/**
 * `@font-face` for every title font, so the editor's pickers and previews
 * show each face as it will render (docs/editor.md, Text). The Player loads
 * the ones a timeline uses on its own, from the same URLs.
 */
export function EditorFontFaces() {
  const css = TEXT_FONTS.flatMap((font) =>
    font.files.map((f) => `@font-face{font-family:'${font.family}';src:url('${FONT_BASE}/${encodeURIComponent(f.file)}') format('truetype');font-weight:${f.weight};font-display:swap;}`),
  ).join('');
  return <style>{css}</style>;
}
