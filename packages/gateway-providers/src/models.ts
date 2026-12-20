import { callGateway, type Gateway, type GatewayDeps } from './gateway.js';

/**
 * What one Flow account's composer is offering right now.
 *
 * Read from the account rather than hardcoded, because the set genuinely
 * varies: Image mode publishes five aspect ratios and neither a duration nor a
 * resolution, Video publishes two ratios plus clip lengths, and a different
 * service tier may offer something else again.
 *
 * `selected` is the more useful half. Flow's settings panel is **sticky per
 * project** — a field left unset renders at whatever the last request chose —
 * so this is the only way to see what "leave it alone" is going to mean today.
 */
export interface FlowSetting {
  /** Every value this control offers, as the composer labels it. */
  options: string[];
  /** What the composer is currently set to, and therefore what unset means. */
  selected?: string | null;
}

export interface FlowOptions {
  account: string;
  /** Keyed by control: `duration`, `resolution`, `aspect_ratio`, `output_count`, `source`. */
  video?: Record<string, FlowSetting>;
  image?: Record<string, FlowSetting>;
}

/**
 * How long reading the panel may take.
 *
 * Not a JSON route: it opens the project, leaves agent mode and expands the
 * settings drawer in a real browser, then does it a second time for the other
 * mode. Measured past two minutes on a cold profile, so the default
 * one-minute call timeout cut it off every time.
 *
 * Exported because the caller's own abort signal has to agree with it —
 * `callGateway` honours whichever fires first, so a shorter signal upstream
 * makes this decorative.
 */
export const FLOW_OPTIONS_TIMEOUT_MS = 180_000;

/**
 * What the gateway's own request schema accepts, per mode and control.
 *
 * The fallback, and the reason a Flow dropdown is never slow. Reading the live
 * panel drives a real browser — measured past three minutes on a cold profile —
 * and nobody waits that long for a dropdown, so a control is filled from this
 * immediately and upgraded to the account's real list once a read has landed.
 *
 * These are *labels*, in the composer's own spelling, so one code path turns
 * both sources into options. `contract.test.ts` asserts every value here
 * against the committed OpenAPI document, so it cannot drift from what the
 * gateway will actually accept.
 */
export const FLOW_FALLBACK: Record<'video' | 'image', Record<string, FlowSetting>> = {
  video: {
    duration: { options: ['4s', '6s', '8s', '10s'] },
    resolution: { options: ['360p', '720p'] },
    aspect_ratio: { options: ['16:9', '9:16'] },
    output_count: { options: ['x1', 'x2', 'x3', 'x4'] },
  },
  image: {
    // Five, where video has two. This asymmetry is why a portrait thumbnail is
    // possible and why the two modes have separate option sets.
    aspect_ratio: { options: ['16:9', '9:16', '4:3', '3:4', '1:1'] },
    output_count: { options: ['x1', 'x2', 'x3', 'x4'] },
  },
};

export function readFlowOptions(ctx: GatewayDeps, gateway: Gateway): Promise<FlowOptions> {
  return callGateway<FlowOptions>(ctx, gateway, {
    wrapper: 'flow',
    path: '/v1/options',
    timeoutMs: FLOW_OPTIONS_TIMEOUT_MS,
  });
}

/**
 * The wire value behind a composer label.
 *
 * The panel says `4s`, `x1` and `720p`; the request schema takes `4`, `1` and
 * `"720p"`. Two of the four controls therefore need unwrapping, and getting it
 * wrong is not a visible failure — Flow accepts the request and ignores the
 * setting.
 *
 * Returned as a string because that is what a dropdown holds. The form
 * renderer's `coerceEnum` turns it back into a number against the field's own
 * `enum`, which is why the numeric fields keep theirs.
 */
export function flowOptionValue(control: string, label: string): string {
  if (control === 'duration') return label.replace(/s$/i, '');
  if (control === 'output_count') return label.replace(/^x/i, '');
  return label;
}

/** One control's values as dropdown entries, with the sticky one marked. */
export function flowSettingOptions(
  control: string,
  setting: FlowSetting | undefined,
): { value: string; label: string; detail: string }[] {
  return (setting?.options ?? []).map((label) => ({
    value: flowOptionValue(control, label),
    label,
    // The whole reason this is read live rather than listed: an operator can
    // see which value an untouched field will inherit.
    detail: label === setting?.selected ? 'currently set in Flow' : '',
  }));
}

/**
 * The model catalogues the gateway actually publishes, which is fewer than it
 * looks.
 *
 * There used to be a Flow one here. There is not any more: `GET /flow/v1/models`
 * does not exist, and the dropdown fed from it answered 404 on every open. The
 * roster is a dropdown inside Flow's own composer, and the gateway enumerates
 * the *toggle* groups (`GET /v1/options`) rather than the models — so a Flow
 * model is typed, by display name, and a prefix is enough.
 */

