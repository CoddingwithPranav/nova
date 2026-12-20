/**
 * How a finished job's `output` reads on the phone. Files are shown from the
 * job's artifacts, so a value that is only a file reference is dropped here;
 * text is lifted out as copyable blocks; the rest is kept as data.
 */

export interface OutputParts {
  texts: Array<{ key: string; text: string }>;
  data: Record<string, unknown> | null;
}

function isFileRef(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record['artifactId'] === 'string' && (record['type'] === 'file' || 'mimeType' in record || 'filename' in record);
}

function isFileRefList(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(isFileRef);
}

export function splitOutput(output: unknown): OutputParts {
  if (output === null || output === undefined) return { texts: [], data: null };
  if (typeof output === 'string') return { texts: output.trim() ? [{ key: 'output', text: output }] : [], data: null };
  if (typeof output !== 'object' || Array.isArray(output)) return { texts: [], data: { output } };

  const texts: OutputParts['texts'] = [];
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(output as Record<string, unknown>)) {
    if (isFileRef(value) || isFileRefList(value)) continue;
    // Ids and short codes are data; words are text.
    if (typeof value === 'string' && value.trim() && (value.length > 40 || /\s/.test(value.trim()))) texts.push({ key, text: value });
    else if (value !== null && value !== undefined && value !== '') data[key] = value;
  }
  return { texts, data: Object.keys(data).length ? data : null };
}
