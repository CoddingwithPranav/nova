import { describe, expect, it } from 'vitest';
import { withRealLength } from './chapters.js';

describe('withRealLength', () => {
  it('rewrites the planned minutes in a title to the real length', () => {
    const kit = [{ platform: 'youtube', title: 'lamp-lit drift lofi — sketch & study (21 min)' }, { platform: 'instagram' }];
    expect(withRealLength(kit, 1148.8)).toEqual([{ platform: 'youtube', title: 'lamp-lit drift lofi — sketch & study (19 min)' }, { platform: 'instagram' }]);
  });

  it('leaves a title that names no length alone', () => {
    expect(withRealLength([{ title: 'Rainy study lofi' }], 1200)).toEqual([{ title: 'Rainy study lofi' }]);
  });
});
