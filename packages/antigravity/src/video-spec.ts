import { ui } from '@homelab/tool-sdk';
import { z } from 'zod';

/**
 * What a scene video may be.
 *
 * The standalone server validated this by hand, in a function that rebuilt the
 * object field by field. The rebuilding is the security property and it is
 * kept: the composition renders *only* these fields, so a caller cannot smuggle
 * a component name, a JSX tree or a script into a Remotion render by adding a
 * key. Zod strips unknown keys for the same reason, and `videoSpecSchema.parse`
 * is the only way in.
 *
 * It is Zod rather than hand-rolled now because a tool's input schema is what
 * generates the manual run form, the node inspector and the binding picker —
 * a hand-rolled validator would mean writing all three by hand as well.
 */

/** The three frames the composition is laid out for. */
export const VIDEO_FORMATS = ['1280x720', '720x1280', '1080x1080'] as const;
export type VideoFormat = (typeof VIDEO_FORMATS)[number];

/**
 * Real numeric enums, not a union of literals.
 *
 * `z.union([z.literal(4), …])` serialises as `anyOf` with `const`s, and the
 * form renderer's select reads `enum` — so the dropdown comes out empty and
 * nothing coerces the `<select>`'s string back to a number. Strings here
 * sidestep it entirely, and `execute` splits the pair.
 */
export const videoFormatField = ui(
  z.enum(VIDEO_FORMATS).describe('The frame shape. Landscape, portrait, or square.'),
  { control: 'select', label: 'Format' },
);

export const MAX_SCENES = 8;
export const MAX_TOTAL_SECONDS = 60;

export const videoSceneSchema = z.object({
  heading: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('The large line. Up to 100 characters.'),
  body: ui(
    z.string().trim().min(1).max(400).describe('The supporting line. Up to 400 characters.'),
    { control: 'textarea' },
  ),
  // No `color` control exists in `ui-hints`, so the node gets a validated text
  // field with the default in the placeholder. The Video Studio panel renders a
  // real picker over the same value, because it is hand-built and can.
  accent: ui(
    z
      .string()
      .regex(/^#[0-9a-f]{6}$/i, 'Accent must be a six-digit hex colour, like #dff463')
      .describe('The accent bar, as a six-digit hex colour.'),
    { control: 'text', placeholder: '#dff463' },
  ),
  durationSeconds: z
    .number()
    .min(1)
    .max(10)
    .describe('How long this scene holds, in seconds. 1 to 10.'),
});

export type VideoScene = z.infer<typeof videoSceneSchema>;

export const videoSpecInputSchema = z
  .object({
    title: z.string().trim().min(1).max(100).describe('Names the render. Up to 100 characters.'),
    format: videoFormatField,
    scenes: z
      .array(videoSceneSchema)
      .min(1)
      .max(MAX_SCENES)
      .describe(`The scenes, in order. 1 to ${MAX_SCENES}.`),
  })
  // Checked here rather than in `execute` so an impossible render is refused at
  // submit, before it takes a slot and two minutes to find out.
  .refine(
    (spec) => spec.scenes.reduce((total, scene) => total + scene.durationSeconds, 0) <= MAX_TOTAL_SECONDS,
    { message: `The scenes must total ${MAX_TOTAL_SECONDS} seconds or fewer`, path: ['scenes'] },
  );

export type VideoSpecInput = z.infer<typeof videoSpecInputSchema>;

/**
 * What the composition is handed.
 *
 * `fps` is **not an input**. It is fixed at 30 and applied here, where the
 * value cannot be mistaken for something an operator chose — the trap that
 * makes a `.default()` on a gated field wrong applies to anything a caller
 * must not be able to set.
 */
export interface VideoSpec {
  title: string;
  width: number;
  height: number;
  fps: 30;
  scenes: VideoScene[];
}

export function videoSpecFrom(input: VideoSpecInput): VideoSpec {
  const [width, height] = input.format.split('x').map(Number) as [number, number];
  return {
    title: input.title,
    width,
    height,
    fps: 30,
    scenes: input.scenes.map((scene) => ({
      heading: scene.heading,
      body: scene.body,
      accent: scene.accent,
      durationSeconds: scene.durationSeconds,
    })),
  };
}

/** Total frames, which is what the composition's duration is measured in. */
export function videoFrameCount(spec: VideoSpec): number {
  return Math.ceil(
    spec.scenes.reduce((total, scene) => total + scene.durationSeconds, 0) * spec.fps,
  );
}
