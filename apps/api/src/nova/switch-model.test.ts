import { describe, expect, it } from 'vitest';
import type { NovaConversationDto, NovaMessageDto } from '@homelab/shared';
import { toAgentMessages } from './nova.service.js';

function assistant(model: string | null): NovaMessageDto {
  return {
    id: 'm1',
    position: 1,
    role: 'assistant',
    content: null,
    status: 'complete',
    toolCalls: [
      {
        id: 'c1',
        type: 'function',
        function: { name: 'check', arguments: '{}' },
        thoughtSignature: 'sig-from-gemini',
      },
    ],
    toolCallId: null,
    name: null,
    model,
    credentialId: 'acc-1',
    createdAt: '2026-09-26T10:00:00.000Z',
  };
}

function conversation(model: string, message: NovaMessageDto): NovaConversationDto {
  return {
    id: 'c',
    title: 't',
    credentialId: 'acc-2',
    model,
    reasoningEffort: null,
    createdAt: '2026-09-26T10:00:00.000Z',
    updatedAt: '2026-09-26T10:00:00.000Z',
    messages: [message],
  };
}

const signatureOf = (messages: ReturnType<typeof toAgentMessages>) =>
  (messages[0] as { tool_calls?: { thoughtSignature?: string }[] }).tool_calls?.[0]?.thoughtSignature;

describe('toAgentMessages after a switch', () => {
  it('keeps a signature the same model wrote', () => {
    expect(signatureOf(toAgentMessages(conversation('gemini-3-pro', assistant('gemini-3-pro'))))).toBe('sig-from-gemini');
  });

  it('drops a signature another model wrote, keeping the call itself', () => {
    const messages = toAgentMessages(conversation('claude-sonnet-4-6', assistant('gemini-3-pro')));
    expect(signatureOf(messages)).toBeUndefined();
    expect((messages[0] as { tool_calls?: { id: string }[] }).tool_calls?.[0]?.id).toBe('c1');
  });

  it('leaves a row from before the column existed alone', () => {
    expect(signatureOf(toAgentMessages(conversation('claude-sonnet-4-6', assistant(null))))).toBe('sig-from-gemini');
  });
});
