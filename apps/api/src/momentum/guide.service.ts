import { Injectable, Logger } from '@nestjs/common';
import { AntigravityGateway, DEFAULT_TEXT_MODEL, frameFinished, frameText, readFrames, type ChatMessage } from '@homelab/antigravity';
import { GUIDE_RULES } from '@homelab/shared';
import { AntigravityAccountStore } from '../antigravity/account-store.js';

/** What the Guide says when no account could answer — the page never breaks on it. */
export const GUIDE_UNAVAILABLE =
  "I can't reach my thinking right now — the AI accounts are busy or signed out. Everything else in Momentum works; try me again in a little while.";

/**
 * Your Guide (docs/momentum.md, Guide). One question to Antigravity, read to
 * its finish frame — never to the socket's close, which upstream holds open
 * after `finishReason` (CLAUDE.md, "A Nova turn ends at the finish frame").
 *
 * Not a Job, for the reason the Antigravity chat is not one: a person is
 * waiting on the page for the words. It rides `AntigravityGateway`'s own
 * per-account queue on the same account store Nova uses, so it never puts a
 * second request on an account Google is still answering.
 */
@Injectable()
export class GuideService {
  private readonly logger = new Logger(GuideService.name);
  private readonly gateway: AntigravityGateway;

  constructor(accounts: AntigravityAccountStore) {
    this.gateway = new AntigravityGateway(accounts, undefined, { requestTimeoutMs: 90_000 });
  }

  /**
   * Ask, with the coaching rules and the person's context ahead of the
   * conversation. Returns the answer, or `GUIDE_UNAVAILABLE` — a coach that
   * throws is a page that breaks, and nothing here is worth that.
   */
  async ask(context: string, history: readonly { role: 'user' | 'guide'; content: string }[], sessionId: string): Promise<{ text: string; ok: boolean }> {
    const messages: ChatMessage[] = [
      { role: 'system', content: `${GUIDE_RULES}\n\nWhat you know about this person:\n${context}` },
      ...history.slice(-16).map((message): ChatMessage => ({ role: message.role === 'guide' ? 'assistant' : 'user', content: message.content })),
    ];
    try {
      const result = await this.gateway.chat({ model: DEFAULT_TEXT_MODEL, messages, user: sessionId, temperature: 0.7 }, null);
      if (!result.response.ok) {
        const body = await result.response.text().catch(() => '');
        this.logger.warn(`Guide: Antigravity answered ${result.response.status}: ${body.slice(0, 200)}`);
        return { text: GUIDE_UNAVAILABLE, ok: false };
      }
      let text = '';
      for await (const frame of readFrames(result.response)) {
        text += frameText(frame);
        if (frameFinished(frame)) break;
      }
      const answer = text.trim();
      return answer ? { text: answer, ok: true } : { text: GUIDE_UNAVAILABLE, ok: false };
    } catch (error) {
      this.logger.warn(`Guide: ${error instanceof Error ? error.message : String(error)}`);
      return { text: GUIDE_UNAVAILABLE, ok: false };
    }
  }

  /** A one-shot question with no conversation — feedback, a plan, a check-in. */
  async once(context: string, question: string, sessionId: string) {
    return this.ask(context, [{ role: 'user', content: question }], sessionId);
  }
}
