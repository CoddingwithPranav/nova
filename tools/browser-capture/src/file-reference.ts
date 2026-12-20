/**
 * Reading the file references upstream nodes produce.
 *
 * The same shapes the email node accepts, for the same reason: a binding may
 * point at a whole reference object, a bare id, or an array of either, and
 * refusing the ones obviously meant would make the node feel broken.
 */
export interface FileReference {
  artifactId: string;
  filename?: string;
  mimeType?: string;
}

export function parseFileReferences(value: unknown): FileReference[] {
  if (!value) return [];
  const entries = Array.isArray(value) ? value : [value];

  return entries.flatMap((entry): FileReference[] => {
    if (typeof entry === 'string') return entry.trim() ? [{ artifactId: entry.trim() }] : [];
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      const id = record['artifactId'] ?? record['id'];
      if (typeof id === 'string' && id) {
        return [
          {
            artifactId: id,
            ...(typeof record['filename'] === 'string' ? { filename: record['filename'] } : {}),
            ...(typeof record['mimeType'] === 'string' ? { mimeType: record['mimeType'] } : {}),
          },
        ];
      }
    }
    return [];
  });
}
