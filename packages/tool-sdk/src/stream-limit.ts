import { Transform, type Readable } from 'node:stream';

/**
 * Thrown when a stream carries more bytes than the caller allowed.
 *
 * A separate class rather than a generic Error because the worker maps it to a
 * permanent failure: a response that is too big will be too big on the next
 * attempt too, so retrying only transfers the same bytes again.
 */
export class ArtifactTooLargeError extends Error {
  constructor(
    readonly maxBytes: number,
    readonly filename?: string,
  ) {
    super(
      `Artifact${filename ? ` "${filename}"` : ''} exceeds the ${maxBytes} byte limit and was not stored`,
    );
    this.name = 'ArtifactTooLargeError';
  }
}

/**
 * Passes a stream through, counting bytes, and destroys it the moment the limit
 * is passed.
 *
 * The counting has to happen *in the pipeline* rather than as a `Content-Length`
 * check before it: a chunked HTTP response declares no length, and a hostile or
 * merely broken upstream can declare one length and send another. This is the
 * only place that can be sure, because it sees the bytes.
 *
 * Failing mid-transfer leaves a PENDING artifact row and a partial object,
 * which is exactly the state the two-phase write already knows how to settle —
 * so the guard needs no cleanup path of its own.
 */
export function limitBytes(source: Readable, maxBytes: number, filename?: string): Readable {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error(`maxBytes must be a positive number, got ${maxBytes}`);
  }

  let seen = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        // Destroying the source as well as erroring the transform is what
        // actually stops the transfer. Erroring alone leaves the upstream
        // socket draining bytes nobody will ever read.
        source.destroy();
        callback(new ArtifactTooLargeError(maxBytes, filename));
        return;
      }
      callback(null, chunk);
    },
  });

  // `pipe` rather than `pipeline`: the caller owns the destination and its
  // lifecycle, and forwarding the error is all this needs to do.
  source.on('error', (cause) => counter.destroy(cause));
  return source.pipe(counter);
}
