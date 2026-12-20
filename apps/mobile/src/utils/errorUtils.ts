import { isAxiosError } from 'axios';

/**
 * Every error the UI shows goes through here — never a raw `error.message`.
 *
 * The API answers Nest's shape (`{ message, statusCode }`, `message` sometimes
 * an array of Zod issues); Better Auth answers `{ message, code }`.
 */
export function getErrorMessage(error: unknown, fallback = 'Something went wrong.'): string {
  if (isAxiosError(error)) {
    if (!error.response) return 'The lab could not be reached. Check the address and your connection.';
    const data = readBody(error.response.data);
    const message = data?.message;
    if (typeof message === 'string' && message) return message;
    if (Array.isArray(message) && typeof message[0] === 'string') return message[0];
    return `The lab answered ${error.response.status}.`;
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/**
 * A request made with `responseType: 'arraybuffer'` (a voice preview) gets its
 * error body as bytes too; without decoding it every failure read "The lab
 * answered 400." and the reason — no account picked, quota spent — was lost.
 */
function readBody(data: unknown): { message?: unknown } | undefined {
  if (!(data instanceof ArrayBuffer)) return data as { message?: unknown } | undefined;
  try {
    return JSON.parse(new TextDecoder().decode(data)) as { message?: unknown };
  } catch {
    return undefined;
  }
}
