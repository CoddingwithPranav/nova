import { ToolCancelledError, type ToolContext } from '@homelab/tool-sdk';
import { extractJsonBy, jsonText } from '@homelab/antigravity';
import type { ProductDocument, ProductOutline, ProductSection } from '@homelab/shared';
import { JSON_ONLY, lessonsLine, normaliseSection, recentLessons, unreadable, write } from './common.js';

/**
 * A whole document, written one section per question.
 *
 * One question for twelve pages of exercises gets a model that runs out of
 * steam by part four; one per section keeps every part as full as the first,
 * and each finished section is checkpointed, so a retry after a timeout on
 * part six resumes at part six instead of paying for one to five again
 * (ADR 0023's rule, applied to words).
 */

export interface DocumentRequest {
  outline: ProductOutline;
  /** What each section is made of — the workbook's exercises, the template's trackers. */
  sectionBrief: string;
  author: string;
  language: string;
  model?: string | undefined;
  credentialId?: string | undefined;
}

const SYSTEM =
  'You write digital products people finish: clear, specific, warm and practical. You write the actual content, never a description of it — real examples, real prompts, real checklist items. Every page gives the reader something to do. You answer in JSON made of typed blocks.';

export const BLOCK_GUIDE = [
  'Blocks — use the right one for each thing:',
  '{"type":"text","title":optional,"text":paragraphs, blank line between them, **bold** allowed}',
  '{"type":"list","title":optional,"items":[strings]}',
  '{"type":"checklist","title":optional,"items":[things to tick off]}',
  '{"type":"exercise","title":short,"text":the question or task,"lines":how many writing lines, 2-10}',
  '{"type":"table","title":optional,"columns":[names],"rows":[[cells]]}',
  '{"type":"tracker","title":short,"columns":[names],"lines":how many empty rows, 5-20}',
  '{"type":"callout","title":"Tip" or similar,"text":one short idea}',
  '{"type":"quote","title":who said it,"text":the quote — only real, attributable quotes}',
  '{"type":"notes","lines":how many lines}',
].join('\n');

function sectionPrompt(request: DocumentRequest, index: number, lessons: string[]): string {
  const { outline } = request;
  const section = outline.sections[index]!;
  return [
    `You are writing part ${index + 1} of ${outline.sections.length} of "${outline.title}" — a ${outline.format.replace('-', ' ')}.`,
    `Promise of the whole product: ${outline.promise}`,
    `For: ${outline.audience}`,
    `All parts: ${outline.sections.map((entry, at) => `${at + 1}. ${entry.heading}`).join(' · ')}`,
    '',
    `This part: "${section.heading}". Goal: ${section.goal}`,
    section.points.length > 0 ? `It covers: ${section.points.join('; ')}` : null,
    '',
    request.sectionBrief,
    lessonsLine(lessons),
    `Write in ${request.language}.`,
    '',
    BLOCK_GUIDE,
    '',
    JSON_ONLY,
    `{"heading": ${/^Page \d+$/.test(section.heading) ? 'a short title for this page' : `"${section.heading.replace(/"/g, "'")}"`}, "intro": two or three sentences on why this part matters, "blocks": [blocks]}`,
  ]
    .filter((line) => line !== null)
    .join('\n');
}

function framePrompt(request: DocumentRequest): string {
  const { outline } = request;
  return [
    `Write the opening and closing pages of "${outline.title}" — ${outline.subtitle}.`,
    `Promise: ${outline.promise}. Transformation: ${outline.transformation}. For: ${outline.audience}.`,
    `Parts: ${outline.sections.map((entry, at) => `${at + 1}. ${entry.heading}`).join(' · ')}`,
    `Write in ${request.language}.`,
    '',
    JSON_ONLY,
    '{"introduction": a welcome and how to use this product, 120-220 words, blank line between paragraphs, "closing": what to do next and a short encouragement, 80-160 words}',
  ].join('\n');
}

export async function writeDocument(ctx: ToolContext, request: DocumentRequest, band: [number, number]): Promise<{ document: ProductDocument; accounts: string[] }> {
  const { outline } = request;
  const lessons = await recentLessons(ctx);
  const saved = ctx.checkpoint.previous;
  const done: ProductSection[] = Array.isArray(saved?.['sections']) && saved['title'] === outline.title ? (saved['sections'] as ProductSection[]) : [];
  let frame = saved?.['title'] === outline.title && saved['frame'] && typeof saved['frame'] === 'object' ? (saved['frame'] as { introduction: string; closing: string }) : null;
  const accounts = new Set<string>();
  const steps = outline.sections.length + 1;
  const [from, to] = band;
  const span = (to - from) / steps;

  for (let index = done.length; index < outline.sections.length; index += 1) {
    if (ctx.signal.aborted) throw new ToolCancelledError(ctx.jobId);
    const start = Math.round(from + span * index);
    await ctx.reportProgress(start, `Writing part ${index + 1} of ${outline.sections.length}: ${outline.sections[index]!.heading}`);
    const answer = await write(ctx, {
      system: SYSTEM,
      prompt: sectionPrompt(request, index, lessons),
      model: request.model,
      credentialId: request.credentialId,
      band: [start, Math.round(start + span)],
    });
    if (answer.accountId) accounts.add(answer.accountId);
    const parsed = extractJsonBy(answer.text, ['heading', 'intro', 'blocks']);
    const section = parsed ? normaliseSection({ ...parsed, heading: parsed['heading'] ?? outline.sections[index]!.heading }) : null;
    if (!section || section.blocks.length < 2) throw unreadable(`part ${index + 1} as blocks`, answer.text);
    done.push(section);
    await ctx.checkpoint.save({ title: outline.title, sections: done, ...(frame ? { frame } : {}) });
  }

  if (!frame) {
    await ctx.reportProgress(Math.round(to - span), 'Writing the welcome and closing pages');
    const answer = await write(ctx, { system: SYSTEM, prompt: framePrompt(request), model: request.model, credentialId: request.credentialId, band: [Math.round(to - span), to] });
    if (answer.accountId) accounts.add(answer.accountId);
    const parsed = extractJsonBy(answer.text, ['introduction', 'closing']);
    frame = { introduction: jsonText(parsed?.['introduction'], 6000), closing: jsonText(parsed?.['closing'], 4000) };
    await ctx.checkpoint.save({ title: outline.title, sections: done, frame });
  }

  return {
    document: {
      title: outline.title,
      subtitle: outline.subtitle,
      author: request.author,
      format: outline.format,
      language: request.language,
      introduction: frame.introduction,
      sections: done,
      closing: frame.closing,
    },
    accounts: [...accounts],
  };
}
