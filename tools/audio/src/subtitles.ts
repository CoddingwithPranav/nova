/**
 * Transcript → text, SRT, VTT or JSON. Pure; ported from vectorize-studio's
 * speech core.
 */

export type TranscriptFormat = 'text' | 'srt' | 'vtt' | 'json';

export interface Segment {
  start: number;
  end: number;
  text: string;
}

const pad = (n: number, width = 2) => String(Math.floor(n)).padStart(width, '0');

function stamp(seconds: number, separator: ',' | '.'): string {
  const ms = Math.round(seconds * 1000);
  return `${pad(ms / 3_600_000)}:${pad((ms / 60_000) % 60)}:${pad((ms / 1000) % 60)}${separator}${pad(ms % 1000, 3)}`;
}

export function toSrt(segments: Segment[]): string {
  return segments.map((s, i) => `${i + 1}\n${stamp(s.start, ',')} --> ${stamp(s.end, ',')}\n${s.text}\n`).join('\n');
}

export function toVtt(segments: Segment[]): string {
  return `WEBVTT\n\n${segments.map((s) => `${stamp(s.start, '.')} --> ${stamp(s.end, '.')}\n${s.text}\n`).join('\n')}`;
}

export function formatTranscript(text: string, segments: Segment[], format: TranscriptFormat): string {
  if (format === 'srt') return toSrt(segments);
  if (format === 'vtt') return toVtt(segments);
  if (format === 'json') return JSON.stringify({ text, segments }, null, 2);
  return text;
}
