/** Pure helpers for the on-phone app files (`cache.ts`), kept apart so Jest needs no native module. */

/** An app's file on the phone — by artifact id, which is also its version. */
export function appFileName(artifactId: string): string {
  return `${artifactId.replace(/[^a-zA-Z0-9_-]/g, '_')}.html`;
}

/** The files in the apps folder that no kept version names — including half-finished downloads. */
export function staleAppFiles(names: string[], keepArtifactIds: string[]): string[] {
  const keep = new Set(keepArtifactIds.map(appFileName));
  return names.filter((name) => !keep.has(name));
}

/**
 * The origin a saved app runs at in the WebView: stable per *saved app*, not
 * per file, so the app's own localStorage survives a fix; and different for
 * every app, so no two share their data.
 */
export function appOrigin(savedAppId: string): string {
  return `https://app-${savedAppId.toLowerCase().replace(/[^a-z0-9-]/g, '')}.nova.local/`;
}

/** The first letter of a name, for its tile. */
export function appInitial(name: string): string {
  const match = name.trim().match(/[\p{L}\p{N}]/u);
  return match ? match[0].toUpperCase() : '•';
}
