import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, ToolTransientError, type HttpResponse } from '@homelab/tool-sdk';
import { mailerooProvider } from './maileroo.js';

function http(over: Partial<HttpResponse> = {}) {
  const request = vi.fn(async (url: string) => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    url,
    redirects: [],
    durationMs: 120,
    body: Buffer.from(JSON.stringify({ success: true, data: { reference_id: 'ref_1' } })),
    ...over,
  }));
  return { request };
}

const message = {
  to: [{ address: 'a@x.test', name: 'Alice' }],
  subject: 'Hello',
  text: 'Body',
};

const credentials = { apiKey: 'mk_secret', from: 'lab@x.test' };

describe('sending', () => {
  it('posts the message and returns the reference id', async () => {
    const client = http();
    const result = await mailerooProvider.send(message, { http: client, credentials });

    expect(result).toMatchObject({ messageId: 'ref_1', provider: 'maileroo' });
    expect(result.accepted).toEqual(['a@x.test']);
  });

  it('sends the key as a header, never in the URL or body', async () => {
    const client = http();
    await mailerooProvider.send(message, { http: client, credentials });

    const [url, options] = client.request.mock.calls[0]!;
    expect(String(url)).not.toContain('mk_secret');
    expect(String(options?.body)).not.toContain('mk_secret');
    expect(options?.headers?.['x-api-key']).toBe('mk_secret');
  });

  it('uses the credential From when the message names none', async () => {
    const client = http();
    await mailerooProvider.send(message, { http: client, credentials });

    const body = JSON.parse(String(client.request.mock.calls[0]?.[1]?.body)) as {
      from: { address: string };
    };
    expect(body.from.address).toBe('lab@x.test');
  });

  it('maps a display name onto the provider field name', async () => {
    const client = http();
    await mailerooProvider.send(message, { http: client, credentials });

    const body = JSON.parse(String(client.request.mock.calls[0]?.[1]?.body)) as {
      to: Array<{ address: string; display_name?: string }>;
    };
    expect(body.to[0]).toEqual({ address: 'a@x.test', display_name: 'Alice' });
  });

  it('base64-encodes an attachment', async () => {
    const client = http();
    await mailerooProvider.send(
      {
        ...message,
        attachments: [
          { filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('hello') },
        ],
      },
      { http: client, credentials },
    );

    const body = JSON.parse(String(client.request.mock.calls[0]?.[1]?.body)) as {
      attachments: Array<{ content: string; file_name: string }>;
    };
    expect(body.attachments[0]).toMatchObject({
      file_name: 'a.txt',
      content: Buffer.from('hello').toString('base64'),
    });
  });

  it('refuses a stream, which this transport cannot encode', async () => {
    // The node buffers first for a buffering provider, so reaching here is a
    // wiring mistake and should say so rather than sending an empty file.
    const { Readable } = await import('node:stream');
    await expect(
      mailerooProvider.send(
        {
          ...message,
          attachments: [
            { filename: 'a.txt', contentType: 'text/plain', content: Readable.from(['x']) },
          ],
        },
        { http: http(), credentials },
      ),
    ).rejects.toThrow(/was not buffered/);
  });
});

describe('failures', () => {
  const failing = (status: number, body: unknown = {}) =>
    http({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });

  it('treats a rejected key as permanent', async () => {
    await expect(
      mailerooProvider.send(message, { http: failing(401), credentials }),
    ).rejects.toThrow(ToolPermanentError);
  });

  it('treats rate limiting and 5xx as transient', async () => {
    for (const status of [429, 500, 502]) {
      await expect(
        mailerooProvider.send(message, { http: failing(status), credentials }),
      ).rejects.toThrow(ToolTransientError);
    }
  });

  it('points at domain verification when the provider complains about the sender', async () => {
    // The single most common Maileroo setup failure.
    await expect(
      mailerooProvider.send(message, {
        http: failing(400, { success: false, message: 'Sender domain is not verified' }),
        credentials,
      }),
    ).rejects.toMatchObject({ remediation: expect.stringContaining('verified') });
  });

  it('treats a 200 with success:false as a failure', async () => {
    // The API answers 200 for some rejections; trusting the status alone
    // would report a send that never happened.
    await expect(
      mailerooProvider.send(message, {
        http: failing(200, { success: false, message: 'Invalid recipient' }),
        credentials,
      }),
    ).rejects.toThrow(/Invalid recipient/);
  });

  it('treats a non-JSON body as transient', async () => {
    await expect(
      mailerooProvider.send(message, { http: failing(200, '<html>502</html>'), credentials }),
    ).rejects.toThrow(ToolTransientError);
  });
});
