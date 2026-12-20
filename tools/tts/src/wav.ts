/**
 * The RIFF header Gemini leaves off.
 *
 * Gemini's speech routes return raw PCM — 24 kHz, 16-bit, one channel — as
 * base64 with no container. Written to storage as-is it is a file nothing
 * plays; forty-four bytes in front of it make it a WAV every player, ffmpeg
 * and browser understands. Pure, so it is tested by the byte.
 */

export interface PcmFormat {
  sampleRate: number;
  channels: number;
  bitDepth: number;
}

export const GEMINI_PCM: PcmFormat = { sampleRate: 24_000, channels: 1, bitDepth: 16 };

export function pcmToWav(pcm: Buffer, format: PcmFormat = GEMINI_PCM): Buffer {
  const blockAlign = (format.channels * format.bitDepth) / 8;
  const byteRate = format.sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(format.channels, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(format.bitDepth, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Seconds of audio in a WAV, or null for anything that is not one.
 *
 * Walks the chunks rather than trusting offset 40: a server that streams its
 * WAV (Kokoro does) writes placeholder sizes — `0xFFFFFFFF` in the RIFF
 * header, nonsense in the data chunk — and may put a LIST chunk before the
 * data. The byte rate comes from `fmt `, and when the data chunk's stated
 * size is missing or impossible, the bytes that are actually there are it.
 */
export function wavDurationSeconds(wav: Buffer): number | null {
  if (wav.length < 44) return null;
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return null;
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= wav.length) {
      byteRate = wav.readUInt32LE(body + 8);
    } else if (id === 'data') {
      if (byteRate <= 0) return null;
      const available = wav.length - body;
      const dataBytes = size === 0 || size === 0xffffffff || size > available ? available : size;
      return Math.round((dataBytes / byteRate) * 1000) / 1000;
    }
    offset = body + size + (size % 2);
  }
  return null;
}
