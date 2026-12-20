import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import { KaggleApiError } from './client.js';

/**
 * Kaggle's failures, sorted into the two that matter: worth retrying, or not.
 *
 * The distinction is not cosmetic. A `ToolTransientError` goes back through
 * admission with backoff and will occupy a scheduler slot again; a
 * `ToolPermanentError` stops immediately. Getting it wrong in the generous
 * direction means a bad API key is retried for an hour against a rate-limited
 * account, which is how a free quota gets spent on nothing.
 *
 * Every message carries a `remediation`, because the run view renders it beside
 * the failure and it is usually the only thing an operator needs to read.
 */

export function mapKaggleError(error: unknown): Error {
  if (!(error instanceof KaggleApiError)) {
    return error instanceof Error ? error : new Error(String(error));
  }

  const { status, message } = error;

  if (status === 401) {
    return new ToolPermanentError(`Kaggle rejected the credentials: ${message}`, undefined, {
      remediation:
        'Check the username and key on this credential. They come from kaggle.json — ' +
        'Kaggle → Settings → API → Create Legacy API Key. The username is your Kaggle ' +
        'handle, not your email.',
    });
  }

  if (status === 403) {
    // 403 covers both "this key may not do that" and "you have used your
    // quota". They need different actions, and Kaggle's own message is the
    // only thing that separates them, so it is quoted rather than replaced.
    return new ToolPermanentError(`Kaggle refused the request: ${message}`, undefined, {
      remediation:
        'Usually one of: the account has not accepted the notebook terms, phone ' +
        'verification is required before GPUs are available, or the weekly GPU quota ' +
        '(about 30 hours) is spent. The quota resets weekly and is visible on your ' +
        'Kaggle account page.',
    });
  }

  if (status === 404) {
    return new ToolPermanentError(`Kaggle could not find it: ${message}`, undefined, {
      remediation:
        'If this node names a custom notebook, check the owner/kernel-slug is exactly ' +
        'right and that the notebook is not private to another account.',
    });
  }

  if (status === 429) {
    return new ToolTransientError(`Kaggle is rate limiting: ${message}`, undefined, {
      remediation: 'Too many API calls. The node retries on its own.',
    });
  }

  if (status >= 500) {
    return new ToolTransientError(`Kaggle had a server error: ${message}`, undefined, {
      remediation: 'Kaggle-side and usually brief. The node retries on its own.',
    });
  }

  return new ToolPermanentError(`Kaggle call failed: ${message}`, undefined, {
    remediation: `The ${error.endpoint} endpoint answered ${status}.`,
  });
}

/**
 * A notebook that ran and failed, as opposed to an API call that failed.
 *
 * Treated as permanent. The notebook is deterministic given its parameters, so
 * the same source will fail the same way — retrying would spend GPU quota to
 * observe the identical traceback. The tail of the log is attached because it
 * is where the actual Python error is, and an operator should not have to open
 * Kaggle to see it.
 */
export function notebookFailed(failureMessage: string | null, log: string): Error {
  const tail = lastLines(log, 20);
  const detail = failureMessage ?? 'The notebook stopped without a message.';

  // The most common first failure on a new account, and the least
  // self-explanatory. Kaggle accepts `enableInternet: true` and records it on
  // the kernel, but the sandbox still has no DNS until the account is phone
  // verified — so the notebook fails several frames deep inside
  // `huggingface_hub` with "Cannot send a request, as the client has been
  // closed" or a name-resolution error, neither of which mentions Kaggle,
  // internet, or verification. Confirmed against a real unverified account.
  if (looksLikeNoInternet(log)) {
    return new ToolPermanentError(
      'The Kaggle notebook could not reach the internet, so the model could not be downloaded.',
      undefined,
      {
        remediation:
          'Kaggle blocks outbound network access until the account is phone verified, even ' +
          'though it accepts the "internet on" setting. Open kaggle.com/settings, verify your ' +
          'phone number, then run this node again. Nothing needs changing here.',
      },
    );
  }

  return new ToolPermanentError(`The Kaggle notebook failed: ${detail}`, undefined, {
    remediation:
      'This is a failure inside the notebook, not in the connection to Kaggle. The end ' +
      'of its log follows; the usual causes are a model name that no longer exists, a ' +
      'gated model needing a Hugging Face token in Kaggle Secrets, or running out of ' +
      `VRAM.\n\n${tail}`,
  });
}

/** The several unrelated-looking ways a blocked sandbox reports itself. */
function looksLikeNoInternet(log: string): boolean {
  return (
    log.includes('Cannot send a request, as the client has been closed') ||
    log.includes('Temporary failure in name resolution') ||
    log.includes('Could not resolve host') ||
    log.includes('Name or service not known') ||
    /We couldn't connect to ['"]?https?:\/\/huggingface\.co/.test(log)
  );
}

/** A run that outlived its budget. */
export function notebookTimedOut(elapsedMs: number, slug: string): Error {
  return new ToolTransientError(
    `The Kaggle notebook did not finish within ${Math.round(elapsedMs / 60_000)} minutes.`,
    undefined,
    {
      remediation:
        'Kaggle runs are batch work and queue behind other users, so a cold start can be ' +
        'slow. Raise the timeout on this node, or check the notebook directly at ' +
        `https://www.kaggle.com/code (kernel ${slug}).`,
    },
  );
}

/**
 * A push Kaggle accepted but never got round to running.
 *
 * Distinct from a timeout on purpose. A run that timed out was executing and
 * may simply need longer; this one never started, so the kernel spent the
 * whole wait still showing the *previous* version's `complete` status and that
 * version's output. Reporting it as "did not finish" would send an operator
 * looking for a slow model that never loaded.
 */
export function notebookNeverStarted(elapsedMs: number, slug: string): Error {
  return new ToolTransientError(
    `Kaggle did not start this run within ${Math.round(elapsedMs / 60_000)} minutes.`,
    undefined,
    {
      remediation:
        "The push was accepted but the new version never began — usually the account's " +
        'GPU quota is spent or its notebook sessions are all in use. The output already ' +
        'on the kernel belongs to an earlier run and was deliberately not used. Check ' +
        `https://www.kaggle.com/code (kernel ${slug}), then run this node again.`,
    },
  );
}

function lastLines(text: string, count: number): string {
  const lines = text.trimEnd().split('\n');
  return lines.slice(-count).join('\n');
}
