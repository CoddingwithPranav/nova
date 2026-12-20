import { splitOutput } from './output';

describe('splitOutput', () => {
  it('lifts prose out as text and keeps the rest as data', () => {
    const parts = splitOutput({ text: 'The weather in Delhi is warm.', tokens: 12, model: 'gemini-flash' });
    expect(parts.texts).toEqual([{ key: 'text', text: 'The weather in Delhi is warm.' }]);
    expect(parts.data).toEqual({ tokens: 12, model: 'gemini-flash' });
  });

  it('drops file references, which are shown from the job’s artifacts', () => {
    const parts = splitOutput({ image: { type: 'file', artifactId: 'a1', mimeType: 'image/png' }, frames: [{ artifactId: 'b', filename: 'f.png' }] });
    expect(parts).toEqual({ texts: [], data: null });
  });

  it('reads a bare string and nothing', () => {
    expect(splitOutput('hello there').texts).toEqual([{ key: 'output', text: 'hello there' }]);
    expect(splitOutput(null)).toEqual({ texts: [], data: null });
  });
});
