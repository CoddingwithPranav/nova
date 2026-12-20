import { Transform } from 'node:stream';

/** Drops the first `count` bytes of a stream — for resuming an upload mid-file. */
export function skipBytes(count: number): Transform {
  let remaining = count;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (remaining <= 0) return callback(null, chunk);
      if (chunk.length <= remaining) {
        remaining -= chunk.length;
        return callback();
      }
      const rest = chunk.subarray(remaining);
      remaining = 0;
      callback(null, rest);
    },
  });
}
