import { parseMarkdown, parseSpans } from './markdown';

describe('markdown', () => {
  it('reads blocks', () => {
    const blocks = parseMarkdown('# Today\n\nThree **things**:\n- one\n- two\n1. first\n\n```\ncode here\n```');
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'bullet', 'bullet', 'numbered', 'code']);
    expect(blocks[5]).toEqual({ kind: 'code', text: 'code here' });
  });

  it('joins soft-wrapped lines into one paragraph', () => {
    expect(parseMarkdown('a\nb\n\nc')).toHaveLength(2);
  });

  it('reads spans', () => {
    expect(parseSpans('a **b** `c` *d* [e](https://x.y)')).toEqual([
      { text: 'a ' },
      { text: 'b', bold: true },
      { text: ' ' },
      { text: 'c', code: true },
      { text: ' ' },
      { text: 'd', italic: true },
      { text: ' ' },
      { text: 'e', href: 'https://x.y' },
    ]);
  });

  it('leaves a lone asterisk alone', () => {
    expect(parseSpans('5 * 3 = 15')).toEqual([{ text: '5 * 3 = 15' }]);
  });
});
