import { expect, test } from 'vitest';
import { framesToCompletion, geminiFrameToChunk, parseSseFrames, toGeminiRequest } from './codec.js';

test('OpenAI messages, images, tools, and generation options convert to Gemini', () => {
  const result = toGeminiRequest({
    model: 'gemini-3.5-flash',
    messages: [
      { role: 'system', content: 'Be exact.' },
      { role: 'user', content: [
        { type: 'text', text: 'Inspect this' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } },
      ] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"id":7}' } }] },
      { role: 'tool', name: 'lookup', tool_call_id: 'call_1', content: '{"ok":true}' },
    ],
    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { id: { type: 'integer' } } } } }],
    tool_choice: 'required',
    temperature: 0.2,
    max_tokens: 100,
  });

  expect(result.systemInstruction).toEqual({ parts: [{ text: 'Be exact.' }] });
  expect(result.contents[0]?.parts[1]).toEqual({ inlineData: { mimeType: 'image/png', data: 'YQ==' } });
  expect(result.contents[1]?.parts[0]?.functionCall).toEqual({ name: 'lookup', args: { id: 7 }, id: 'call_1' });
  expect(result.contents[2]?.parts[0]?.functionResponse).toEqual({ name: 'lookup', response: { ok: true }, id: 'call_1' });
  expect(result.generationConfig).toEqual({ temperature: 0.2, maxOutputTokens: 100 });
  expect(result.toolConfig?.functionCallingConfig && (result.toolConfig.functionCallingConfig as { mode: string }).mode).toBe('ANY');
});

test('web search converts to the native Gemini search tool only when enabled', () => {
  const enabled = toGeminiRequest({
    model: 'gemini-3.5-flash',
    messages: [{ role: 'user', content: 'What changed today?' }],
    web_search: true,
  });
  const disabled = toGeminiRequest({
    model: 'gemini-3.5-flash',
    messages: [{ role: 'user', content: 'What changed today?' }],
  });

  expect(enabled.tools).toEqual([{ google_search: {} }]);
  expect(disabled.tools).toBeUndefined();
});

test('Gemini SSE frames convert to OpenAI completion and chunks', () => {
  const source = [
    'data: {"response":{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Hello "}]}}]}}',
    '',
    'data: {"response":{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"world"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}}',
    '',
    '',
  ].join('\n');
  // The codec answers `Record<string, unknown>`, because what OpenAI calls a
  // completion is a shape the routes forward rather than one this package
  // reasons about. The test names the parts it is asserting on instead of
  // casting the whole thing to `any`.
  interface Completion {
    choices: [{ message: { content: string | null }; finish_reason: string | null }];
    usage?: Record<string, number>;
  }
  interface Chunk {
    choices: [{ delta: { content?: string } }];
  }

  const frames = parseSseFrames(source).frames;
  const completion = framesToCompletion(frames, 'chatcmpl-1', 'model-1', 1) as unknown as Completion;
  expect(completion.choices[0].message.content).toBe('Hello world');
  expect(completion.choices[0].finish_reason).toBe('stop');
  expect(completion.usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });

  const chunk = geminiFrameToChunk(frames[0]!, 'chatcmpl-1', 'model-1', 1) as unknown as Chunk;
  expect(chunk.choices[0].delta.content).toBe('Hello ');
});

/**
 * Gemini 3 refuses a function call handed back without its signature.
 *
 * Measured against the live API from inside the worker (2026-09-21), not read
 * from the documentation:
 *
 *   400 INVALID_ARGUMENT — "Function call is missing a thought_signature in
 *   functionCall parts. This is required for tools to work correctly …
 *   function call `default_api:find_tools`, position 2."
 *
 * The first request of a turn has no prior function call and succeeds; the
 * second — the one carrying the tool's result — is the one that fails. So
 * every Nova turn ran its tool, stored the result and then died before the
 * answer, which looked exactly like an agent that could not call tools at all.
 */
test('a function call carries its thought signature back', () => {
  const payload = toGeminiRequest({
    model: 'antigravity-gemini-3.8-flash',
    messages: [
      { role: 'user', content: 'which tool sends email?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'find_tools', arguments: '{"query":"email"}' },
            thoughtSignature: 'Ct0BAdHtim8_REAL_SIGNATURE',
          },
        ],
      },
      { role: 'tool', name: 'find_tools', tool_call_id: 'call_1', content: '{"count":1}' },
    ],
  });

  const model = payload.contents!.find((content) => content.role === 'model')!;
  const part = model.parts.find((entry) => entry.functionCall)!;
  expect(part.thoughtSignature).toBe('Ct0BAdHtim8_REAL_SIGNATURE');
});

/**
 * A call with no signature still has to be sendable.
 *
 * Every conversation stored before this was fixed has function calls with no
 * signature on them, and so does any frame Google sends without one. The
 * sentinel is Google's own documented bypass — `auth-core` ships it as
 * `SKIP_THOUGHT_SIGNATURE`, citing gemini-cli and Google's .NET SDK — and it
 * is the difference between those conversations working and 400ing for ever.
 */
test('a call with no signature falls back to the documented bypass', () => {
  const payload = toGeminiRequest({
    model: 'antigravity-gemini-3.8-flash',
    messages: [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'check', arguments: '{}' } }],
      },
      { role: 'tool', name: 'check', tool_call_id: 'call_1', content: '{}' },
    ],
  });

  const model = payload.contents!.find((content) => content.role === 'model')!;
  const part = model.parts.find((entry) => entry.functionCall)!;
  expect(part.thoughtSignature).toBe('skip_thought_signature_validator');
});

/** What the model sent is what must come back, so it has to be read off the frame. */
test('the signature is read off the frame beside the call', () => {
  const frame = {
    candidates: [
      {
        content: {
          parts: [
            {
              thoughtSignature: 'sig-from-google',
              functionCall: { name: 'find_tools', args: { query: 'tts' }, id: 'call_7' },
            },
          ],
        },
      },
    ],
  } as unknown as Parameters<typeof framesToCompletion>[0][number];

  const completion = framesToCompletion([frame], 'id', 'model', 0) as unknown as {
    choices: { message: { tool_calls?: { thoughtSignature?: string }[] } }[];
  };

  expect(completion.choices[0]!.message.tool_calls![0]!.thoughtSignature).toBe('sig-from-google');
});
