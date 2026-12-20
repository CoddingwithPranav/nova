import {
  artifactIdOf,
  coerceEnum,
  fieldErrorsOf,
  fileValue,
  fromFraction,
  fromLocalText,
  inlineChoices,
  move,
  parseNumber,
  sliderRange,
  toFraction,
  toLocalText,
} from './form';

describe('inlineChoices', () => {
  it('prefers the hint’s labelled options over the enum', () => {
    expect(
      inlineChoices({ enum: ['a', 'b'], 'x-ui': { options: [{ value: 'a', label: 'Alpha' }] } }),
    ).toEqual([{ value: 'a', label: 'Alpha' }]);
  });

  it('reads an enum, or an array’s item enum', () => {
    expect(inlineChoices({ enum: [4, 6] })).toEqual([
      { value: '4', label: '4' },
      { value: '6', label: '6' },
    ]);
    expect(inlineChoices({ type: 'array', items: { enum: ['x'] } })).toEqual([{ value: 'x', label: 'x' }]);
  });
});

describe('coerceEnum and parseNumber', () => {
  it('gives a numeric enum its number back', () => {
    expect(coerceEnum([4, 6, 8], '6')).toBe(6);
    expect(coerceEnum(['a'], 'b')).toBe('b');
  });

  it('treats empty as unset and keeps garbage for the API to refuse', () => {
    expect(parseNumber('')).toBeUndefined();
    expect(parseNumber('2.5')).toBe(2.5);
    expect(parseNumber('abc')).toBe('abc');
  });
});

describe('sliderRange', () => {
  it('offers a slider only for a bounded, not-too-fine range', () => {
    expect(sliderRange({ type: 'integer', minimum: 1, maximum: 10 })).toEqual({ min: 1, max: 10, step: 1 });
    expect(sliderRange({ type: 'integer', minimum: 0, maximum: 100_000 })).toBeNull();
    expect(sliderRange({ type: 'number', minimum: 0 })).toBeNull();
  });

  it('maps a position onto the field’s step and back', () => {
    const range = { min: 0, max: 1, step: 0.1 };
    expect(fromFraction(0.34, range)).toBe(0.3);
    expect(fromFraction(1.2, range)).toBe(1);
    expect(toFraction(0.5, range)).toBe(0.5);
    expect(toFraction(undefined, range)).toBe(0);
  });
});

describe('local date text', () => {
  it('round-trips an instant through the field’s text', () => {
    const iso = fromLocalText('2026-09-28 14:05');
    expect(iso).not.toBeNull();
    expect(toLocalText(iso)).toBe('2026-09-28 14:05');
  });

  it('refuses a date that does not exist', () => {
    expect(fromLocalText('2026-02-30 10:00')).toBeNull();
    expect(fromLocalText('tomorrow')).toBeNull();
  });
});

describe('file values', () => {
  it('writes the dashboard’s shape and reads all three reference shapes', () => {
    const value = fileValue({ id: 'a1', filename: 'x.png', mimeType: 'image/png', bytes: 10 });
    expect(value).toEqual({ type: 'file', artifactId: 'a1', filename: 'x.png', mimeType: 'image/png', size: 10 });
    expect(artifactIdOf(value)).toBe('a1');
    expect(artifactIdOf('b2')).toBe('b2');
    expect(artifactIdOf({ id: 'c3' })).toBe('c3');
    expect(artifactIdOf(undefined)).toBeNull();
  });

  it('moves one entry, and ignores a move off either end', () => {
    expect(move(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(move(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
  });
});

describe('fieldErrorsOf', () => {
  it('reads Zod’s tree from a tool’s 400', () => {
    expect(
      fieldErrorsOf({ message: 'Invalid input', issues: { errors: [], properties: { prompt: { errors: ['Required'] } } } }),
    ).toEqual({ prompt: 'Required' });
  });

  it('answers nothing for a body it does not recognise', () => {
    expect(fieldErrorsOf('nope')).toEqual({});
    expect(fieldErrorsOf({ message: 'x' })).toEqual({});
  });
});
