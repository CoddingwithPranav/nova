import { appFileName, appInitial, appOrigin, staleAppFiles } from './files';

describe('the apps on the phone', () => {
  it('names a file by its artifact id, safely', () => {
    expect(appFileName('cmuabc123')).toBe('cmuabc123.html');
    expect(appFileName('../etc')).toBe('___etc.html');
  });

  it('finds the files no saved version points at, half-finished downloads included', () => {
    const names = ['a1.html', 'a2.html', 'a3.html', 'a4.html.part'];
    expect(staleAppFiles(names, ['a1', 'a3'])).toEqual(['a2.html', 'a4.html.part']);
  });

  it('runs each saved app at its own stable origin', () => {
    expect(appOrigin('cmuAPP1')).toBe('https://app-cmuapp1.nova.local/');
    expect(appOrigin('x')).not.toBe(appOrigin('y'));
  });

  it('draws a tile letter from the name', () => {
    expect(appInitial('  budget planner')).toBe('B');
    expect(appInitial('🙂 Mood')).toBe('M');
    expect(appInitial('')).toBe('•');
  });
});
