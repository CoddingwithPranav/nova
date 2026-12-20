import { GEMINI_TTS_DEFAULT_VOICE, GEMINI_TTS_VOICES } from '@homelab/shared';

/**
 * The two shapes Gemini speaks in, kept pure so both are tested and so the
 * node can fall from one to the other in a single run.
 *
 * Google's documentation moved speech to the Interactions API
 * (`POST /v1beta/interactions`, `response_format: { type: "audio" }`) in
 * 2026; the older `generateContent` with `responseModalities: ["AUDIO"]` is
 * what the 2.5 TTS previews were launched on and still answers. Which one a
 * given key and model accept is found out by asking, not assumed — the node
 * tries the documented route first and the other on a refusal that names the
 * route rather than the request.
 */

export type GeminiTtsRoute = 'interactions' | 'generateContent';
export const GEMINI_TTS_ROUTES: readonly GeminiTtsRoute[] = ['interactions', 'generateContent'];

/** Gemini's speech routes answer 24 kHz, 16-bit, mono PCM — no container. */
export const GEMINI_TTS_SAMPLE_RATE = 24_000;

export interface GeminiTtsInput {
  model: string;
  text: string;
  /** "cheerfully, like a radio host" — prefixed as an instruction Gemini reads. */
  style?: string | undefined;
  /** One voice, or two named speakers whose lines the text carries as `Name: …`. */
  speakers: Array<{ name?: string | undefined; voice: string }>;
}

/** The prompt: the style instruction Google's guide shows, then the text. */
export function promptOf(input: Pick<GeminiTtsInput, 'text' | 'style'>): string {
  const style = input.style?.trim();
  return style ? `Say ${style}: ${input.text}` : input.text;
}

export function buildGeminiTtsBody(route: GeminiTtsRoute, input: GeminiTtsInput): Record<string, unknown> {
  const prompt = promptOf(input);
  const dialogue = input.speakers.length > 1;

  if (route === 'interactions') {
    return {
      model: input.model,
      input: prompt,
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: dialogue
          ? input.speakers.map((speaker) => ({ speaker: speaker.name, voice: speaker.voice }))
          : [{ voice: input.speakers[0]?.voice ?? GEMINI_DEFAULT_VOICE }],
      },
    };
  }

  return {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: dialogue
        ? {
            multiSpeakerVoiceConfig: {
              speakerVoiceConfigs: input.speakers.map((speaker) => ({
                speaker: speaker.name,
                voiceConfig: { prebuiltVoiceConfig: { voiceName: speaker.voice } },
              })),
            },
          }
        : { voiceConfig: { prebuiltVoiceConfig: { voiceName: input.speakers[0]?.voice ?? GEMINI_DEFAULT_VOICE } } },
    },
  };
}

export function geminiTtsUrl(base: string, route: GeminiTtsRoute, model: string): string {
  return route === 'interactions' ? `${base}/interactions` : `${base}/models/${encodeURIComponent(model)}:generateContent`;
}

/**
 * The base64 PCM from either answer, and the mime type it claims.
 *
 * **Interactions puts the audio under `steps[].content[]`** — one step of
 * `type: "model_output"` holding one content part of `type: "audio"` with
 * `data` and `mime_type`. Captured off the wire on 2026-09-17; it is not the
 * `output_audio` the node was first written against, which Google never sent.
 * That mismatch made every successful Interactions reply read as "answered
 * without audio", permanent, with a remediation blaming the model — and since
 * the route *had* answered, the fallback to `generateContent` never ran.
 * Every step is walked, not only the first: a thinking model may put a
 * `thought` step before its output.
 *
 * `generateContent` answers with `candidates[0].content.parts[].inlineData`,
 * which has not moved.
 */
export function extractGeminiAudio(payload: unknown): { data: string; mimeType: string | null } | null {
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as {
    steps?: Array<{ type?: unknown; content?: Array<{ type?: unknown; data?: unknown; mime_type?: unknown }> }>;
    candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: unknown; mimeType?: unknown } }> } }>;
  };
  for (const step of body.steps ?? []) {
    for (const part of step.content ?? []) {
      if (part.type === 'audio' && typeof part.data === 'string') {
        return { data: part.data, mimeType: typeof part.mime_type === 'string' ? part.mime_type : null };
      }
    }
  }
  for (const part of body.candidates?.[0]?.content?.parts ?? []) {
    if (typeof part.inlineData?.data === 'string') {
      return { data: part.inlineData.data, mimeType: typeof part.inlineData.mimeType === 'string' ? part.inlineData.mimeType : null };
    }
  }
  return null;
}

/**
 * Whether a refusal is about the *route* — unknown path, unknown field, a
 * model that does not answer on this API — rather than about the request.
 * Only those are worth trying the other route for.
 */
export function refusesRoute(status: number, stated: string | undefined): boolean {
  if (status === 404) return true;
  if (status !== 400) return false;
  return /unknown name|not supported|Unrecognized|Invalid JSON payload|not found for API version|response_format|responseModalities|interactions/i.test(
    stated ?? '',
  );
}

/** The voice list lives in `shared`, where the dashboard and the phone can read it. */
export const GEMINI_VOICES = GEMINI_TTS_VOICES;
export const GEMINI_DEFAULT_VOICE = GEMINI_TTS_DEFAULT_VOICE;
