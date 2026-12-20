/**
 * Saving a file to disk from an authenticated API.
 *
 * A plain `<a href>` to the API cannot carry an error: a 404 or a 401 renders
 * as a downloaded page of JSON named after the file the user wanted. Fetching
 * to a blob first means a failure is a rejected promise the caller can report,
 * and the filename is ours to set rather than the server's to negotiate.
 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';

  // Firefox requires the anchor to be in the document for the click to count.
  document.body.append(anchor);
  anchor.click();
  anchor.remove();

  // Revoking synchronously races the download in Safari; a tick is enough.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Saves an in-memory value as a JSON file, for exports built client-side. */
export function saveJson(value: unknown, filename: string): void {
  saveBlob(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }), filename);
}

/** Turns an arbitrary name into something safe to hand a filesystem. */
export function toDownloadName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9.]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'download'
  );
}
