import {
  FailureCode,
  ToolCancelledError,
  ToolPermanentError,
  ToolTransientError,
  type ToolContext,
} from '@homelab/tool-sdk';
import {
  geminiGenerate,
  nodeStateOf,
  refusalReason,
  saveNodeState,
  type Gateway,
  type RefusalReason,
} from '@homelab/gateway-providers';

/**
 * A content refusal, answered by rewriting the prompt rather than by asking
 * another account.
 *
 * The incident: a Sabzi Squad scene was refused by Flow on three accounts in
 * a row — "I can't generate the video you requested right now due to
 * interests of third-party content providers. Please edit your prompt and try
 * again." The filter reads the prompt and the source frame, never the
 * account, so walking the roster only asked the same question three times.
 * The provider's own instruction is to edit the prompt, and nothing else can.
 *
 * So a refused node asks Gemini, through the same gateway, to rewrite the
 * prompt with whatever reads as somebody else's property taken out — a named
 * studio or style, a brand, a real person, a film line or a song lyric — and
 * submits that on its next attempt. At most `MAX_REWRITES` times, each
 * rewrite told what was refused before it; then the node fails, coded
 * `CONTENT_REFUSED`, which is what the Discord alert keys on.
 *
 * The state lives in the checkpoint's node-owned key, tied to the prompt it
 * was made for: an operator who edits the prompt starts clean, and one who
 * presses *Retry failed nodes* after the last refusal starts a fresh cycle,
 * because the state is dropped when the node gives up. A refusal is never
 * charged ("You have not been charged for this generation").
 */
export const MAX_REWRITES = 2;

interface RefusalState {
  /** The prompt the operator's graph supplied — the rewrite is only valid for it. */
  forPrompt: string;
  rewrittenPrompt: string;
  rewrites: number;
  /** Every prompt already refused, the original first. */
  refused: string[];
  /** The provider's last words. */
  lastRefusal: string;
}

function refusalStateOf(ctx: ToolContext, prompt: string): RefusalState | null {
  const raw = nodeStateOf(ctx.checkpoint.previous)?.['refusal'];
  if (!raw || typeof raw !== 'object') return null;
  const state = raw as Partial<RefusalState>;
  if (state.forPrompt !== prompt || typeof state.rewrittenPrompt !== 'string') return null;
  return {
    forPrompt: state.forPrompt,
    rewrittenPrompt: state.rewrittenPrompt,
    rewrites: typeof state.rewrites === 'number' ? state.rewrites : 1,
    refused: Array.isArray(state.refused) ? state.refused.filter((p): p is string => typeof p === 'string') : [],
    lastRefusal: typeof state.lastRefusal === 'string' ? state.lastRefusal : '',
  };
}

export function isContentRefused(error: unknown): error is ToolPermanentError {
  return error instanceof ToolPermanentError && error.code === FailureCode.CONTENT_REFUSED;
}

export interface Rewritten<R> {
  result: R;
  /** The prompt actually sent, when it was not the one supplied. */
  sentPrompt: string | null;
  rewrites: number;
}

/**
 * Runs a generation with `prompt`, or with the rewrite an earlier refusal of
 * this job earned. On a refusal, rewrites and fails transiently so the next
 * attempt submits the rewrite; past `MAX_REWRITES`, fails for good.
 */
export async function withRefusalRewrite<R>(
  ctx: ToolContext,
  gateway: Gateway,
  options: { prompt: string; label: string; hasImage: boolean; maxRewrites?: number | undefined },
  run: (prompt: string) => Promise<R>,
): Promise<Rewritten<R>> {
  const maxRewrites = options.maxRewrites ?? MAX_REWRITES;
  const state = refusalStateOf(ctx, options.prompt);
  const sent = state?.rewrittenPrompt ?? options.prompt;
  if (state) {
    ctx.logger.info(`${options.label}: submitting rewrite ${state.rewrites} of a refused prompt`, { sentPrompt: sent });
    await ctx.reportProgress(8, `${options.label}: resubmitting with a rewritten prompt (rewrite ${state.rewrites} of ${maxRewrites})`);
  }

  try {
    const result = await run(sent);
    return { result, sentPrompt: state ? sent : null, rewrites: state?.rewrites ?? 0 };
  } catch (cause) {
    if (!isContentRefused(cause)) throw cause;

    const refused = [...(state?.refused ?? [options.prompt]), ...(state ? [sent] : [])];
    const rewrites = state?.rewrites ?? 0;
    const giveUp = (why: string) => {
      const tried = rewrites > 0 ? ` Tried ${rewrites} rewrite${rewrites === 1 ? '' : 's'}; the last prompt sent was: "${sent}"` : '';
      const frame = options.hasImage && maxRewrites === 0
        ? ' The prompt was not rewritten yet: with a source image attached the frame is usually what the filter reads, so the run redraws the still it came from and tries again before touching the wording.'
        : options.hasImage
          ? ' Both rungs were tried — a redrawn source still, then a rewritten prompt — and the filter refused all of them, so the subject itself is what it objects to. Change the character or the scene on the node that describes them.'
          : '';
      return new ToolPermanentError(`${cause.message}${why}`, cause, {
        code: FailureCode.CONTENT_REFUSED,
        remediation: `${cause.remediation ?? 'Rephrase the prompt.'}${tried}${frame}`,
      });
    };

    if (rewrites >= maxRewrites) {
      // Dropped so that *Retry failed nodes* starts a fresh cycle from the
      // original prompt rather than failing again on arrival.
      await saveNodeState(ctx, null);
      throw giveUp('');
    }

    await ctx.reportProgress(10, `${options.label}: the provider refused the prompt — asking Gemini to rewrite it`);
    // Which filter spoke decides what the rewrite must change: a safety
    // refusal is about the subject, an originality one about whose property
    // the scene resembles. One instruction for both rewrote the wrong thing.
    const reason = refusalReason(cause.message);
    const rewrite =
      (await rewritePrompt(ctx, gateway, {
        original: options.prompt,
        refused,
        refusal: cause.message,
        hasImage: options.hasImage,
        reason,
      })) ?? (reason === 'safety' ? null : withoutQuotedSpeech(options.prompt, refused));
    if (rewrite === null) {
      await saveNodeState(ctx, null);
      throw giveUp(' (the prompt could not be rewritten automatically)');
    }

    const next: RefusalState = {
      forPrompt: options.prompt,
      rewrittenPrompt: rewrite,
      rewrites: rewrites + 1,
      refused,
      lastRefusal: cause.message,
    };
    await saveNodeState(ctx, { refusal: next });
    ctx.logger.warn(`${options.label}: content refused; rewrite ${next.rewrites} saved for the next attempt`, {
      refusal: cause.message,
      rewrittenPrompt: rewrite,
    });
    throw new ToolTransientError(`${cause.message} — rewritten (${next.rewrites} of ${maxRewrites}) and resubmitting`, cause, {
      retryAfterMs: 5_000,
      remediation: `The provider's content filter refused the prompt, so it was rewritten and is submitted again: "${rewrite}"`,
    });
  }
}

/**
 * Asks Gemini for a version of the prompt the filter will pass. Null when it
 * could not — Gemini down, signed out, or an answer that is not a prompt —
 * because a failed rewrite must not turn a refusal into some other error.
 */
export async function rewritePrompt(
  ctx: ToolContext,
  gateway: Gateway,
  options: { original: string; refused: string[]; refusal: string; hasImage: boolean; reason?: RefusalReason },
): Promise<string | null> {
  try {
    const answer = await geminiGenerate(ctx, gateway, {
      prompt: rewriteInstruction(options),
      model: 'gemini-flash',
      timeoutMs: 180_000,
    });
    const cleaned = cleanRewrite(answer.text, options.original);
    if (cleaned === null) {
      ctx.logger.warn(`Gemini's rewrite was not usable as a prompt: ${answer.text.slice(0, 300)}`);
    }
    return cleaned;
  } catch (cause) {
    if (cause instanceof ToolCancelledError) throw cause;
    ctx.logger.warn(`Could not rewrite the refused prompt: ${(cause as Error).message}`);
    return null;
  }
}

export function rewriteInstruction(options: {
  original: string;
  refused: string[];
  refusal: string;
  hasImage: boolean;
  reason?: RefusalReason;
}): string {
  if ((options.reason ?? 'originality') === 'safety') return safetyInstruction(options);
  const earlier = options.refused.slice(1);
  // Flow's own words are not quoted: an instruction carrying "I can't
  // generate … third-party content providers" made Gemini decline the
  // rewrite too, twice in a row on the live run.
  return [
    'A video generator\'s content filter refused the prompt below, citing third-party content. Nothing in it is explicit; the filter is matching on something that reads like a known property or a quotation.',
    '',
    'Rewrite the prompt so its content filter accepts it. The usual triggers are anything that reads as somebody else\'s property:',
    '- a named or recognisable studio, film franchise, animation house or "in the style of" phrase — describe the look in plain visual terms instead (lighting, shapes, colours, materials);',
    '- brands, logos, trademarks, celebrities or real people;',
    '- quoted dialogue that could be a line from a film, a song lyric or a catchphrase — paraphrase it so it keeps its meaning and language but is clearly original;',
    '- anything violent, sexual or demeaning, softened to something a family audience would see.',
    '',
    'Keep everything else exactly: the characters and how they look, the setting, the action, the camera movement, the timing, the language of any speech, and the constraints (no text on screen, and so on). Keep it about as long as the original.',
    options.hasImage ? 'The video continues from a supplied image, so keep describing what happens next rather than re-describing the image.' : null,
    earlier.length > 0
      ? `\nThese earlier rewrites were refused too, so the trigger is not the wording alone — go further than they did: remove EVERY quoted line and describe what is said indirectly instead (say "teases the pastry with a pet name in Hinglish", not the words); drop any costume, ceremony, wedding, romance or celebrity-like detail; keep the characters, the setting, the action and the camera.\n${earlier.map((p) => `- ${p}`).join('\n')}`
      : null,
    '',
    'Answer with the rewritten prompt only — no preamble, no quotes, no explanation.',
    '',
    'PROMPT:',
    options.original,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

/**
 * The rewrite instruction for a **safety** refusal.
 *
 * A separate instruction rather than a clause on the originality one, because
 * the two ask for opposite things: originality says keep the character and
 * change what surrounds it, safety says the character is the problem. Given
 * the originality instruction, a safety refusal was rewritten by taking out
 * studio names that were never there and every scene was refused again.
 *
 * The cues are named rather than left to judgement, because the prompt that
 * caused this said "adult" three times and was still refused: the filter
 * reads a strawberry-height figure with a bob, a fringe, hair clips, puffed
 * sleeves and Mary Jane shoes, and the claim does not outweigh the cluster.
 * Flow's own words are not quoted — an instruction carrying another model's
 * refusal makes Gemini decline as well.
 */
function safetyInstruction(options: { original: string; refused: string[]; hasImage: boolean }): string {
  const earlier = options.refused.slice(1);
  return [
    "A video generator's safety filter refused the prompt below under a policy about harmful content involving minors. Nothing in it is explicit: the filter is reading a character as a child.",
    '',
    'Rewrite the prompt so that every character is unmistakably a grown adult. The filter reads a cluster of cues, not a claim, so stating "adult" is not enough on its own — take the cues out:',
    '- height or scale compared with a child, a toy or a doll; if a character is small or miniature by design, keep them small and compare them with objects instead, and say plainly that they are an adult of a stated age;',
    '- a round soft face, chubby or rosy cheeks, oversized or sparkling eyes, a small button or upturned nose — replace them with adult facial structure: a defined jaw, cheekbones, a proportionate nose, fine lines;',
    "- childlike hair and clothing: a bob with a fringe, bunches, hair clips, bows, ribbons, puffed sleeves, a pinafore, a party or frilly frock, knee socks, Mary Jane shoes, patent buckled shoes — replace them with what an adult wears;",
    '- childlike behaviour or framing where it reads as a small child rather than an adult.',
    '',
    'Never answer by sexualising anyone, and never add violence, gore or fear. If a character cannot be made adult without losing the scene, make them plainly middle-aged.',
    '',
    'Keep everything else exactly: the setting, the food or objects, the action, the camera movement, the timing, the sound design, the language of any speech, and the constraints (no text on screen, and so on). Keep it about as long as the original.',
    options.hasImage
      ? 'The video continues from a supplied image, so keep describing what happens next rather than re-describing the image — but do describe the character as an adult where the prompt names them.'
      : null,
    earlier.length > 0
      ? `\nThese earlier versions were refused too, so go further than they did — give the character a stated adult age, adult facial structure and adult clothing outright, and remove every remaining diminutive:\n${earlier.map((p) => `- ${p}`).join('\n')}`
      : null,
    '',
    'Answer with the rewritten prompt only — no preamble, no quotes, no explanation.',
    '',
    'PROMPT:',
    options.original,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

/**
 * Strips what a web chat wraps an answer in, and refuses an answer that is
 * not a prompt.
 *
 * The one that got through: Gemini declined the rewrite with "I'm having a
 * hard time fulfilling your request. Can I help you with something else
 * instead?" — twenty words, so it passed the length floor — and that sentence
 * was submitted to Flow as the scene. A rewrite of a long prompt is itself
 * long, and never talks to the operator.
 */
export function cleanRewrite(text: string, original: string): string | null {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```[a-z]*\n?|```$/gi, '').trim();
  cleaned = cleaned.replace(/^(here('s| is) (the |a |your )?rewritten prompt:?|rewritten prompt:?|prompt:)\s*/i, '').trim();
  cleaned = cleaned.replace(/^["“](.*)["”]$/s, '$1').trim();
  if (isModelRefusal(cleaned)) return null;
  // Shorter than a third of the original is a summary or an apology, not a rewrite.
  if (cleaned.length < Math.max(20, original.trim().length * 0.3)) return null;
  // A reply that is mostly commentary, or the same prompt back, is not a rewrite.
  if (cleaned.length > Math.max(original.length * 3, 4000)) return null;
  if (cleaned === original.trim()) return null;
  return cleaned;
}

/**
 * The rewrite that needs no model: every quoted line taken out and replaced
 * with an indirect description, so the scene still says who speaks and how.
 * `"Aloo says in a slow voice: "Arre … rani!"` becomes `Aloo says a teasing
 * line in a slow voice.` Null when there was nothing to strip, or the result
 * is one already refused.
 */
export function withoutQuotedSpeech(prompt: string, refused: readonly string[]): string | null {
  const stripped = prompt
    .replace(/(\b[\p{L}]+) (says|shouts|whispers|mutters|murmurs|yells|cries|sings|asks|replies)( in [^:"“]{0,80})?:\s*["“][^"”]*["”]/gu, '$1 $2 a short line$3.')
    .replace(/\s*["“][^"”]{2,}["”]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (stripped === prompt.trim() || stripped.length < 20) return null;
  if (refused.some((earlier) => earlier.trim() === stripped)) return null;
  return stripped;
}

/** The chat model declining, in the ways Gemini's web app words it. */
export function isModelRefusal(text: string): boolean {
  const head = text.slice(0, 200);
  return /\b(I'?m|I am) (sorry|having (a hard|trouble)|unable|not able|afraid)|\bI can(no|')t (help|fulfil|do|assist|generate|create|rewrite)|can I help you with something else|\bas an AI\b|I'?m not able to/i.test(head);
}
