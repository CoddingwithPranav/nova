export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stop?: string | string[];
  web_search?: boolean;
  reasoning_effort?: 'low' | 'medium' | 'high';
  tools?: OpenAITool[];
  tool_choice?: 'none' | 'auto' | 'required' | { type: 'function'; function: { name: string } };
  user?: string;
}

export interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content?: string | ChatContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  /**
   * A data URI the real Gemini API accepts as `inlineData` with whatever
   * `mimeType` the URI itself names — the lab's only text model genuinely
   * does understand audio this way, unlike anything else reachable from
   * Antigravity. `ideas.reel-inspire` is the first caller: a Reel's own
   * sound track, so the idea it writes can read the music's style and mood,
   * not only the frames' look.
   */
  | { type: 'audio_url'; audio_url: { url: string } }
  /**
   * A video as a data URI, sent the same way as `inlineData` — Gemini reads
   * motion and timing from it, which a grid of stills cannot carry: a reel's
   * physical comedy was lost when only frames went (2026-10-17).
   */
  | { type: 'video_url'; video_url: { url: string } };

export interface OpenAITool {
  type: 'function';
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /**
   * Gemini's own signature for the thinking that produced this call.
   *
   * Not OpenAI's shape, and carried anyway, because **Gemini 3 refuses a
   * function call handed back without it**: `400 INVALID_ARGUMENT — "Function
   * call is missing a thought_signature in functionCall parts. This is
   * required for tools to work correctly"`. It arrives beside the
   * `functionCall` part on the frame and has to go back beside it on the next
   * request, so it rides on the call rather than being held somewhere else —
   * anywhere else and a stored transcript loses it.
   */
  thoughtSignature?: string;
}

export interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
  thought?: boolean;
  thoughtSignature?: string;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface GeminiPayload {
  contents: GeminiContent[];
  systemInstruction?: { parts: Array<{ text: string }> };
  generationConfig?: Record<string, unknown>;
  tools?: Array<
    | { functionDeclarations: Array<Record<string, unknown>> }
    | { google_search: Record<string, never> }
  >;
  toolConfig?: Record<string, unknown>;
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsage;
  response?: GeminiPayload;
  error?: { code?: number; status?: string; message?: string };
}

export interface GeminiCandidate {
  index?: number;
  content?: GeminiContent;
  finishReason?: string;
}

export interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
}
