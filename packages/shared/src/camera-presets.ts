/**
 * Named camera moves for the editor's Generate clip (docs/editor.md) — the
 * Higgsfield idea, done as words: Flow and Gemini take no camera parameter, so
 * a preset is a sentence appended to the prompt. Plain film grammar, never a
 * studio's name (ORIGINALITY_HINT's lesson).
 */
export interface CameraPreset {
  id: string;
  label: string;
  /** Appended to the operator's prompt. */
  prompt: string;
}

export const CAMERA_PRESETS: readonly CameraPreset[] = [
  { id: 'static', label: 'Static', prompt: 'Locked-off static camera on a tripod, no camera movement.' },
  { id: 'dolly-in', label: 'Dolly in', prompt: 'Slow, smooth dolly push-in towards the subject.' },
  { id: 'dolly-out', label: 'Dolly out', prompt: 'Slow dolly pull-back revealing the surroundings.' },
  { id: 'orbit', label: 'Orbit', prompt: 'The camera orbits smoothly around the subject in a half circle.' },
  { id: 'crash-zoom', label: 'Crash zoom', prompt: 'A sudden fast crash zoom onto the subject.' },
  { id: 'pan-left', label: 'Pan left', prompt: 'Steady horizontal pan from right to left.' },
  { id: 'pan-right', label: 'Pan right', prompt: 'Steady horizontal pan from left to right.' },
  { id: 'tilt-up', label: 'Tilt up', prompt: 'The camera tilts up slowly from the ground to the subject.' },
  { id: 'crane-up', label: 'Crane up', prompt: 'A rising crane shot lifting high above the scene.' },
  { id: 'fpv', label: 'FPV drone', prompt: 'Fast first-person drone flight weaving through the scene.' },
  { id: 'handheld', label: 'Handheld', prompt: 'Handheld camera with natural slight shake, documentary feel.' },
  { id: 'top-down', label: 'Top down', prompt: 'Overhead top-down shot looking straight down.' },
  { id: 'tracking', label: 'Tracking', prompt: 'The camera tracks alongside the subject as it moves.' },
  { id: 'macro', label: 'Macro', prompt: 'Extreme macro close-up with shallow depth of field.' },
];

export function withCameraPreset(prompt: string, presetId: string | undefined): string {
  const preset = CAMERA_PRESETS.find((p) => p.id === presetId);
  if (!preset) return prompt;
  const base = prompt.trim().replace(/[.\s]*$/, '');
  return base ? `${base}. ${preset.prompt}` : preset.prompt;
}
