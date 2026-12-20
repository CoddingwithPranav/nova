/**
 * The Gemini speech request, kept pure. It moved to `@homelab/ai-providers`
 * (`gemini-tts.ts`); this module re-exports it so the node and its tests read
 * unchanged.
 */
export {
  buildGeminiTtsBody,
  extractGeminiAudio,
  GEMINI_DEFAULT_VOICE,
  GEMINI_TTS_ROUTES,
  GEMINI_VOICES,
  geminiTtsUrl,
  promptOf,
  refusesRoute,
  type GeminiTtsInput,
  type GeminiTtsRoute,
} from '@homelab/ai-providers';
