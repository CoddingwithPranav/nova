import type { AudioRoute } from '@modules/audio-route';

import { chooseRoute } from './routing';

const route = (id: string, kind: AudioRoute['kind'], active = false): AudioRoute => ({ id, name: id, kind, active });

describe('chooseRoute', () => {
  const speaker = route('speaker:x', 'speaker', true);
  const buds = route('bluetooth:aa', 'bluetooth');

  it('moves onto a Bluetooth headset when preferred', () => {
    expect(chooseRoute([speaker, buds], null, true)).toBe('bluetooth:aa');
  });

  it('leaves routing alone when the headset is already active or not wanted', () => {
    expect(chooseRoute([route('bluetooth:aa', 'bluetooth', true)], null, true)).toBeNull();
    expect(chooseRoute([speaker, buds], null, false)).toBeNull();
    expect(chooseRoute([speaker], null, true)).toBeNull();
  });

  it('honours a hand-picked route while it is connected', () => {
    expect(chooseRoute([route('speaker:x', 'speaker'), buds], 'speaker:x', true)).toBe('speaker:x');
    expect(chooseRoute([speaker, buds], 'speaker:x', true)).toBeNull();
    // Picked earbuds that are gone: fall back to the rule.
    expect(chooseRoute([speaker], 'bluetooth:gone', true)).toBeNull();
  });
});
