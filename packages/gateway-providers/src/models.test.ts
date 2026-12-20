import { describe, expect, it } from 'vitest';
import { flowOptionValue, flowSettingOptions } from './models.js';

/**
 * Turning Flow's composer labels into the values its request schema takes.
 *
 * The panel says `4s`, `x1` and `720p`; the request takes `4`, `1` and
 * `"720p"`. Two of the four controls need unwrapping, and getting it wrong is
 * **not a visible failure** — Flow accepts the request and ignores the setting,
 * so the clip comes back at whatever the sticky panel was on and the node
 * reports success. That is the same shape as the `download_quality` bug, which
 * is why this is tested rather than eyeballed.
 */

describe('flowOptionValue', () => {
  it('strips the seconds off a clip length', () => {
    expect(flowOptionValue('duration', '4s')).toBe('4');
    expect(flowOptionValue('duration', '10s')).toBe('10');
  });

  it('strips the x off a variation count', () => {
    expect(flowOptionValue('output_count', 'x1')).toBe('1');
    expect(flowOptionValue('output_count', 'x4')).toBe('4');
  });

  it('leaves a resolution and an aspect ratio exactly as the composer spells them', () => {
    // These two go on the wire verbatim — `"720p"` and `"16:9"` are what the
    // request schema's enums contain.
    expect(flowOptionValue('resolution', '720p')).toBe('720p');
    expect(flowOptionValue('aspect_ratio', '16:9')).toBe('16:9');
    expect(flowOptionValue('aspect_ratio', '9:16')).toBe('9:16');
  });

  it('does not maul a value that merely looks like one of those', () => {
    // `360p` ends in no `s` and starts with no `x`; a looser rule that stripped
    // any trailing letter would turn it into `360`.
    expect(flowOptionValue('resolution', '360p')).toBe('360p');
    expect(flowOptionValue('aspect_ratio', '1:1')).toBe('1:1');
  });
});

describe('flowSettingOptions', () => {
  it('keeps the composer label on screen and sends the wire value', () => {
    // The operator recognises `6s` from Flow's own panel; the gateway needs 6.
    expect(
      flowSettingOptions('duration', { options: ['4s', '6s'], selected: '6s' }),
    ).toEqual([
      { value: '4', label: '4s', detail: '' },
      { value: '6', label: '6s', detail: 'currently set in Flow' },
    ]);
  });

  it('marks what an untouched field will inherit', () => {
    // The reason this is read live rather than listed. The panel is sticky per
    // project, so "leave it alone" means whatever the last request chose — and
    // there was no way to see that without opening Flow.
    const marked = flowSettingOptions('aspect_ratio', {
      options: ['16:9', '9:16'],
      selected: '9:16',
    });
    expect(marked.filter((option) => option.detail !== '')).toEqual([
      { value: '9:16', label: '9:16', detail: 'currently set in Flow' },
    ]);
  });

  it('marks nothing when the gateway could not read a selection', () => {
    expect(
      flowSettingOptions('resolution', { options: ['360p', '720p'] }).every(
        (option) => option.detail === '',
      ),
    ).toBe(true);
  });

  it('is empty for a control this account does not have', () => {
    // Image mode has no duration at all. An empty list is the honest answer;
    // the caller turns it into a notice saying so.
    expect(flowSettingOptions('duration', undefined)).toEqual([]);
    expect(flowSettingOptions('duration', { options: [] })).toEqual([]);
  });
});
