import { describe, expect, it, vi } from 'vitest';
import { applyDiscordDecision, type DecisionSurface } from './discord-decision.js';

function surface(): DecisionSurface & {
  deferUpdate: ReturnType<typeof vi.fn>;
  editReply: ReturnType<typeof vi.fn>;
  followUp: ReturnType<typeof vi.fn>;
} {
  return {
    message: { embeds: [{ title: 'Review: Funny sketch', fields: [] }] },
    deferUpdate: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  };
}

const input = {
  approvalId: 'appr_1',
  decision: 'APPROVED' as const,
  comment: '',
  reviewer: { id: '42', name: 'pranav' },
};

describe('applyDiscordDecision', () => {
  it('acknowledges, decides, then rewrites the message and drops the buttons', async () => {
    const target = surface();
    const decide = vi.fn(async () => undefined);

    await expect(applyDiscordDecision(target, decide, input)).resolves.toBe(true);

    expect(target.deferUpdate).toHaveBeenCalledOnce();
    expect(decide).toHaveBeenCalledWith(input);
    const edit = target.editReply.mock.calls[0]?.[0] as { components: unknown[]; embeds: unknown[] };
    expect(edit.components).toEqual([]);
    expect(JSON.stringify(edit.embeds)).toContain('Approve');
    expect(JSON.stringify(edit.embeds)).toContain('pranav');
    expect(target.followUp).not.toHaveBeenCalled();
  });

  it('tells the reviewer privately when the decision is refused, and keeps the buttons', async () => {
    const target = surface();
    const decide = vi.fn(async () => {
      throw new Error('The API refused the decision (401): Authentication required');
    });

    await expect(applyDiscordDecision(target, decide, input)).resolves.toBe(false);

    expect(target.editReply).not.toHaveBeenCalled();
    const reply = target.followUp.mock.calls[0]?.[0] as { content: string; flags: number };
    expect(reply.content).toContain('401');
    expect(reply.flags).toBeTruthy();
  });

  it('still reports success when only the cosmetic edit fails', async () => {
    const target = surface();
    target.editReply.mockRejectedValueOnce(new Error('Unknown Message'));

    await expect(applyDiscordDecision(target, vi.fn(async () => undefined), input)).resolves.toBe(true);
    expect(target.followUp).not.toHaveBeenCalled();
  });
});
