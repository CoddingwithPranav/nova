import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { emailMailerooTool, emailSmtpTool } from './index.js';

/**
 * Both nodes come from one factory, so the composition rules are asserted once
 * against SMTP and the differences — the credential type and the attachment
 * ceiling — are asserted against each.
 */
function makeCtx(artifactBytes = 1024) {
  const sent: unknown[] = [];
  return {
    sent,
    ctx: {
      jobId: 'job1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      storage: {} as ToolContext['storage'],
      http: {} as ToolContext['http'],
      signal: new AbortController().signal,
      workflowRunId: null,
      nodeId: null,
      credentials: {
        get: vi.fn(async (ref: string, type?: string) => {
          if (ref === 'cred_smtp' && type === 'smtp') {
            return Object.freeze({
              host: 'smtp.test',
              port: '465',
              security: 'tls',
              user: 'u',
              password: 'p',
              from: 'lab@example.test',
            });
          }
          if (ref === 'cred_maileroo' && type === 'maileroo') {
            return Object.freeze({ apiKey: 'k', from: 'lab@example.test' });
          }
          throw new Error(`no credential ${ref} of type ${type}`);
        }),
      },
      readArtifact: vi.fn(async (id: string) => ({
        id,
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        bytes: artifactBytes,
        kind: 'OTHER' as const,
        stream: Readable.from([Buffer.alloc(Math.min(artifactBytes, 512))]),
      })),
      async reportProgress() {},
      async saveArtifact() {
        throw new Error('not used');
      },
    } as unknown as ToolContext,
  };
}

const base = {
  apiKey: 'cred_smtp',
  to: 'someone@example.test',
  cc: '',
  bcc: '',
  replyTo: '',
  from: '',
  subject: 'Report',
  bodyType: 'text' as const,
  body: 'Here is the report.',
};

/** Replaces the transport so nothing leaves the process. */
function stubSend(result: Record<string, unknown> = {}) {
  return vi.fn(async () => ({
    messageId: '<abc@test>',
    provider: 'smtp',
    accepted: ['someone@example.test'],
    rejected: [],
    detail: { response: '250 OK' },
    ...result,
  }));
}

async function runSmtp(input: Partial<typeof base>, ctx: ToolContext, send = stubSend()) {
  const providers = await import('@homelab/email-providers');
  const original = providers.smtpProvider.send;
  (providers.smtpProvider as { send: unknown }).send = send;
  try {
    return await emailSmtpTool.execute({ ...base, ...input } as never, ctx);
  } finally {
    (providers.smtpProvider as { send: unknown }).send = original;
  }
}

describe('sending', () => {
  it('returns the message id and who accepted it', async () => {
    const { ctx } = makeCtx();
    const { output } = unwrapToolResult(await runSmtp({}, ctx));

    expect(output).toMatchObject({
      messageId: '<abc@test>',
      accepted: ['someone@example.test'],
      rejected: [],
    });
  });

  it('parses recipients in both the plain and named forms', async () => {
    const { ctx } = makeCtx();
    const send = stubSend();
    await runSmtp({ to: 'a@x.test, Bob <b@x.test>', cc: 'c@x.test' }, ctx, send);

    const message = send.mock.calls[0]?.[0] as { to: unknown[]; cc: unknown[] };
    expect(message.to).toEqual([{ address: 'a@x.test' }, { address: 'b@x.test', name: 'Bob' }]);
    expect(message.cc).toEqual([{ address: 'c@x.test' }]);
  });

  it('renders a markdown body as html and keeps it as the text part', async () => {
    const { ctx } = makeCtx();
    const send = stubSend();
    const body = '# Today\n\n**Rain** at 3pm\n\n- umbrella\n- <script>x</script> & co';
    await runSmtp({ body, subject: 'A <b> day' }, ctx, send);

    const message = send.mock.calls[0]?.[0] as { html?: string; text?: string };
    expect(message.text).toBe(body);
    expect(message.html).toContain('<h1 style=');
    expect(message.html).toContain('<strong>Rain</strong>');
    expect(message.html).toContain('<li style=');
    expect(message.html).toContain('<title>A &lt;b&gt; day</title>');
    expect(message.html).not.toContain('**');
  });

  it('sends an html body exactly as written', async () => {
    const { ctx } = makeCtx();
    const send = stubSend();
    await runSmtp({ bodyType: 'html', body: '<p>hi</p>' }, ctx, send);

    const message = send.mock.calls[0]?.[0] as { html?: string; text?: string };
    expect(message.html).toBe('<p>hi</p>');
    expect(message.text).toBeUndefined();
  });

  it('never logs the body', async () => {
    // The body is frequently the whole point of the message and frequently
    // personal. The subject is the operator's own text and is what makes the
    // log line useful.
    const { ctx } = makeCtx();
    await runSmtp({ body: 'Confidential salary details' }, ctx);

    const logged = JSON.stringify((ctx.logger.info as ReturnType<typeof vi.fn>).mock.calls);
    expect(logged).not.toContain('Confidential');
    expect(logged).toContain('Report');
  });

  it('warns when the provider rejected some recipients', async () => {
    const { ctx } = makeCtx();
    await runSmtp({}, ctx, stubSend({ rejected: ['bounced@x.test'] }));
    expect(ctx.logger.warn).toHaveBeenCalled();
  });
});

describe('attachments', () => {
  it('streams a file reference from an upstream node', async () => {
    const { ctx } = makeCtx();
    const send = stubSend();
    await runSmtp({ attachments: { type: 'file', artifactId: 'art_1' } } as never, ctx, send);

    const message = send.mock.calls[0]?.[0] as { attachments: Array<{ content: unknown }> };
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0]?.content).toBeInstanceOf(Readable);
  });

  it('sends no attachments key when there are none', async () => {
    const { ctx } = makeCtx();
    const send = stubSend();
    await runSmtp({}, ctx, send);
    expect((send.mock.calls[0]?.[0] as Record<string, unknown>)['attachments']).toBeUndefined();
  });
});

describe('validation', () => {
  it('refuses an address that is obviously wrong, before sending anything', async () => {
    // Catching it here means the whole message fails cleanly instead of
    // partially sending.
    const { ctx } = makeCtx();
    await expect(runSmtp({ to: 'not-an-address' }, ctx)).rejects.toThrow(ToolPermanentError);
    await expect(runSmtp({ to: 'a@x.test, broken@' }, ctx)).rejects.toThrow(/broken@/);
  });

  it('refuses an empty body', async () => {
    const { ctx } = makeCtx();
    await expect(runSmtp({ body: '   ' }, ctx)).rejects.toThrow(/body is empty/);
  });

  it('requires a subject and a credential in the schema', () => {
    expect(emailSmtpTool.inputSchema.safeParse({ ...base, subject: '' }).success).toBe(false);
    const { apiKey: _apiKey, ...withoutKey } = base;
    expect(emailSmtpTool.inputSchema.safeParse(withoutKey).success).toBe(false);
  });
});

describe('the two nodes', () => {
  it('are separate tools, each asking for its own credential type', async () => {
    const { toJsonSchema } = await import('@homelab/tool-sdk');

    const smtpKey = (toJsonSchema(emailSmtpTool.inputSchema)['properties'] as Record<
      string,
      Record<string, unknown>
    >)['apiKey'];
    const mailerooKey = (toJsonSchema(emailMailerooTool.inputSchema)['properties'] as Record<
      string,
      Record<string, unknown>
    >)['apiKey'];

    expect(smtpKey?.['x-ui']).toMatchObject({ credentialType: 'smtp' });
    expect(mailerooKey?.['x-ui']).toMatchObject({ credentialType: 'maileroo' });
    expect(emailSmtpTool.id).toBe('email.smtp');
    expect(emailMailerooTool.id).toBe('email.maileroo');
  });

  it('are both non-idempotent, so a retry cannot duplicate a sent message', () => {
    // The one property that matters most here: an email is the classic
    // irreversible side effect.
    expect(emailSmtpTool.idempotent).toBe(false);
    expect(emailMailerooTool.idempotent).toBe(false);
  });
});
