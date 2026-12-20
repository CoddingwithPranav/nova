import { KOKORO_DEFAULT_VOICE, kokoroLanguageOf } from '@homelab/shared';

/** The OpenAI-shaped body Kokoro-FastAPI reads at `POST /v1/audio/speech`. */
export function buildKokoroBody(input: {
  text: string;
  voice?: string | undefined;
  language?: string | undefined;
  speed: number;
  format: 'mp3' | 'wav';
}): Record<string, unknown> {
  const voice = input.voice?.trim() || KOKORO_DEFAULT_VOICE;
  // The language the voice was trained for, unless the operator says
  // otherwise — Hindi text through an English voice's phonemiser is gibberish.
  const language = input.language || kokoroLanguageOf(voice);
  return {
    model: 'kokoro',
    input: input.text,
    voice,
    response_format: input.format,
    speed: input.speed,
    ...(language ? { lang_code: language } : {}),
  };
}

export function kokoroBaseUrl(values: Readonly<Record<string, string>>): string {
  return (values['baseUrl'] ?? '').trim().replace(/\/+$/, '');
}
