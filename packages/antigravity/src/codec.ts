import { randomUUID } from 'node:crypto';
import { SKIP_THOUGHT_SIGNATURE, toGeminiSchema } from '@cortexkit/antigravity-auth-core';
import type {
  ChatCompletionRequest,
  ChatContentPart,
  ChatMessage,
  GeminiCandidate,
  GeminiContent,
  GeminiPart,
  GeminiPayload,
  GeminiUsage,
  OpenAIToolCall,
} from './types.js';

function dataUrl(value: string): { mimeType: string; data: string } {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(value);
  if (!match) throw new Error('Only base64 data URLs are supported for image_url/audio_url/video_url content');
  return { mimeType: match[1]!, data: match[2]! };
}

function contentPart(part: ChatContentPart): GeminiPart {
  if (part.type === 'text') return { text: part.text };
  if (part.type === 'audio_url') return { inlineData: dataUrl(part.audio_url.url) };
  if (part.type === 'video_url') return { inlineData: dataUrl(part.video_url.url) };
  return { inlineData: dataUrl(part.image_url.url) };
}

function textParts(content: ChatMessage['content']): GeminiPart[] {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.map(contentPart);
}

function parseToolArguments(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : { value: parsed };
  } catch {
    return { value };
  }
}

function toolResponse(message: ChatMessage): GeminiPart {
  const response = typeof message.content === 'string'
    ? (() => { try { return JSON.parse(message.content) as unknown; } catch { return message.content; } })()
    : message.content;
  return {
    functionResponse: {
      name: message.name ?? message.tool_call_id ?? 'tool',
      response: response && typeof response === 'object' && !Array.isArray(response)
        ? response as Record<string, unknown>
        : { result: response ?? null },
      ...(message.tool_call_id ? { id: message.tool_call_id } : {}),
    },
  };
}

export function toGeminiRequest(input: ChatCompletionRequest): GeminiPayload {
  const system: string[] = [];
  const contents: GeminiContent[] = [];
  for (const message of input.messages) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = textParts(message.content).map((part) => part.text).filter(Boolean).join('\n');
      if (text) system.push(text);
      continue;
    }
    if (message.role === 'tool') {
      contents.push({ role: 'user', parts: [toolResponse(message)] });
      continue;
    }
    const parts = textParts(message.content);
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) {
        parts.push({
          // The signature Gemini 3 demands back. Without one the request is
          // refused outright, so a call that has none — every call stored
          // before this was carried, and any frame that arrives without one —
          // gets Google's documented bypass instead of nothing.
          thoughtSignature: call.thoughtSignature ?? SKIP_THOUGHT_SIGNATURE,
          functionCall: { name: call.function.name, args: parseToolArguments(call.function.arguments), id: call.id },
        });
      }
    }
    if (parts.length > 0) contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts });
  }

  const generationConfig: Record<string, unknown> = {};
  if (input.temperature !== undefined) generationConfig.temperature = input.temperature;
  if (input.top_p !== undefined) generationConfig.topP = input.top_p;
  if (input.max_tokens !== undefined) generationConfig.maxOutputTokens = input.max_tokens;
  if (input.stop !== undefined) generationConfig.stopSequences = Array.isArray(input.stop) ? input.stop : [input.stop];

  const payload: GeminiPayload = {
    contents,
    ...(system.length ? { systemInstruction: { parts: [{ text: system.join('\n\n') }] } } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };
  if (input.web_search) payload.tools = [{ google_search: {} }];
  if (input.tools?.length) {
    payload.tools = [...(payload.tools ?? []), {
      functionDeclarations: input.tools.map((tool) => ({
        name: tool.function.name,
        ...(tool.function.description ? { description: tool.function.description } : {}),
        parameters: toGeminiSchema(tool.function.parameters ?? { type: 'object', properties: {} }),
      })),
    }];
    if (input.tool_choice) {
      const mode = input.tool_choice === 'none' ? 'NONE' : input.tool_choice === 'required' ? 'ANY' : 'AUTO';
      payload.toolConfig = {
        functionCallingConfig: {
          mode,
          ...(typeof input.tool_choice === 'object' ? { allowedFunctionNames: [input.tool_choice.function.name] } : {}),
        },
      };
    }
  }
  return payload;
}

export function unwrapGeminiFrame(value: unknown): GeminiPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {} as GeminiPayload;
  const frame = value as GeminiPayload;
  return frame.response && typeof frame.response === 'object' ? frame.response : frame;
}

export function parseSseFrames(text: string): { frames: GeminiPayload[]; remainder: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  const chunks = normalized.split('\n\n');
  const remainder = chunks.pop() ?? '';
  const frames: GeminiPayload[] = [];
  for (const chunk of chunks) {
    const data = chunk.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n').trim();
    if (!data || data === '[DONE]') continue;
    frames.push(unwrapGeminiFrame(JSON.parse(data)));
  }
  return { frames, remainder };
}

function finishReason(value?: string): 'stop' | 'length' | 'tool_calls' | 'content_filter' | null {
  switch (value) {
    case 'MAX_TOKENS': return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'PROHIBITED_CONTENT': return 'content_filter';
    case 'STOP': return 'stop';
    default: return value ? 'stop' : null;
  }
}

/**
 * The calls in a frame, each with the signature that sits beside it.
 *
 * `thoughtSignature` is a sibling of `functionCall` on the part, not a field
 * inside it, which is why this reads the *part* rather than the call. Losing
 * it here is what made every second request of a tool-using turn 400.
 */
function toolCalls(parts: GeminiPart[]): OpenAIToolCall[] {
  return parts.flatMap((part) => part.functionCall ? [{
    id: part.functionCall.id ?? `call_${randomUUID().replaceAll('-', '')}`,
    type: 'function' as const,
    function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
    ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
  }] : []);
}

/**
 * A frame, with Antigravity's envelope taken off.
 *
 * The stream wraps each payload as `{response: {candidates: [...]}}` — not
 * always, which is why it is `?? frame` — and every reader here has to look
 * through it. It used to be unwrapped in `frames.ts` alone, by `partsOf` and
 * `frameFinished`, and the readers in this file did not: so a wrapped frame's
 * text and finish reason were read correctly while its `functionCall` parts
 * were invisible, and Nova streamed prose and never called a tool. One
 * function, used by every reader, is what stops the three drifting again.
 */
export function unwrapFrame(frame: GeminiPayload): GeminiPayload {
  return frame.response ?? frame;
}

export function geminiFrameToChunk(input: GeminiPayload, id: string, model: string, created: number): Record<string, unknown> {
  const frame = unwrapFrame(input);
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: (frame.candidates ?? []).map((candidate) => {
      const parts = candidate.content?.parts ?? [];
      const calls = toolCalls(parts);
      return {
        index: candidate.index ?? 0,
        delta: {
          ...(parts.some((part) => typeof part.text === 'string' && !part.thought)
            ? { content: parts.filter((part) => !part.thought).map((part) => part.text ?? '').join('') }
            : {}),
          ...(calls.length ? { tool_calls: calls.map((call, index) => ({ index, ...call })) } : {}),
        },
        finish_reason: calls.length ? 'tool_calls' : finishReason(candidate.finishReason),
      };
    }),
    ...(frame.usageMetadata ? { usage: openAIUsage(frame.usageMetadata) } : {}),
  };
}

export function framesToCompletion(frames: GeminiPayload[], id: string, model: string, created: number): Record<string, unknown> {
  const candidates = new Map<number, { content: string; toolCalls: OpenAIToolCall[]; finish?: string }>();
  let usage: GeminiUsage | undefined;
  for (const input of frames) {
    const frame = unwrapFrame(input);
    if (frame.error) throw new Error(frame.error.message ?? frame.error.status ?? 'Antigravity stream error');
    usage = frame.usageMetadata ?? usage;
    for (const candidate of frame.candidates ?? []) mergeCandidate(candidates, candidate);
  }
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [...candidates.entries()].map(([index, candidate]) => ({
      index,
      message: {
        role: 'assistant',
        content: candidate.content || null,
        ...(candidate.toolCalls.length ? { tool_calls: candidate.toolCalls } : {}),
      },
      finish_reason: candidate.toolCalls.length ? 'tool_calls' : finishReason(candidate.finish),
    })),
    usage: openAIUsage(usage),
  };
}

function mergeCandidate(target: Map<number, { content: string; toolCalls: OpenAIToolCall[]; finish?: string }>, candidate: GeminiCandidate): void {
  const index = candidate.index ?? 0;
  const current = target.get(index) ?? { content: '', toolCalls: [] };
  const parts = candidate.content?.parts ?? [];
  current.content += parts.filter((part) => !part.thought).map((part) => part.text ?? '').join('');
  current.toolCalls.push(...toolCalls(parts));
  if (candidate.finishReason) current.finish = candidate.finishReason;
  target.set(index, current);
}

function openAIUsage(usage?: GeminiUsage): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
  return {
    prompt_tokens: usage?.promptTokenCount ?? 0,
    completion_tokens: usage?.candidatesTokenCount ?? 0,
    total_tokens: usage?.totalTokenCount ?? 0,
  };
}

/**
 * The model's reasoning, which `framesToCompletion` deliberately leaves out.
 *
 * A thinking part arrives in the same `parts` array as the answer, marked
 * `thought: true`, and the completion excludes it — a reasoning trace
 * concatenated into the reply would read as part of the answer. It is still
 * worth having where a node wants to show it, so it is collected separately
 * rather than thrown away.
 *
 * Returns null rather than an empty string when the model did not think, so a
 * caller can tell "no reasoning" from "reasoning that was empty".
 */
export function framesToThoughts(frames: GeminiPayload[]): string | null {
  let thoughts = '';
  for (const input of frames) {
    for (const candidate of unwrapFrame(input).candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        if (part.thought && part.text) thoughts += part.text;
      }
    }
  }
  return thoughts === '' ? null : thoughts;
}

/**
 * The reason the model stopped, straight from the frames.
 *
 * Read separately from the completion because a refusal is not a finish
 * reason the caller should have to dig for: `SAFETY`, `RECITATION` and
 * `PROHIBITED_CONTENT` all become `content_filter` once they pass through
 * `finishReason`, which loses which one it was.
 */
export function rawFinishReason(frames: GeminiPayload[]): string | null {
  for (const input of [...frames].reverse()) {
    for (const candidate of unwrapFrame(input).candidates ?? []) {
      if (candidate.finishReason) return candidate.finishReason;
    }
  }
  return null;
}
