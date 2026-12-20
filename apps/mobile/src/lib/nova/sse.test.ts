import { flushEvents, parseFrame, takeEvents, type SseBuffer } from './sse';

describe('sse framing', () => {
  it('yields each whole frame', () => {
    const buffer: SseBuffer = { rest: '' };
    const events = takeEvents<{ type: string }>(buffer, 'data: {"type":"start"}\n\ndata: {"type":"done"}\n\n');
    expect(events.map((e) => e.type)).toEqual(['start', 'done']);
    expect(buffer.rest).toBe('');
  });

  it('carries a frame split across chunks', () => {
    const buffer: SseBuffer = { rest: '' };
    expect(takeEvents(buffer, 'data: {"type":"del')).toEqual([]);
    expect(takeEvents(buffer, 'ta","text":"hi"}\n')).toEqual([]);
    expect(takeEvents(buffer, '\n')).toEqual([{ type: 'delta', text: 'hi' }]);
  });

  it('reads CRLF framing as well', () => {
    const buffer: SseBuffer = { rest: '' };
    expect(takeEvents(buffer, 'data: {"a":1}\r\n\r\n')).toEqual([{ a: 1 }]);
  });

  it('flushes a last frame with no trailing blank line', () => {
    const buffer: SseBuffer = { rest: '' };
    takeEvents(buffer, 'data: {"type":"done"}');
    expect(flushEvents(buffer)).toEqual([{ type: 'done' }]);
  });

  it('skips comments, pings without data and broken JSON', () => {
    expect(parseFrame(': keep-alive')).toBeNull();
    expect(parseFrame('data: {nope')).toBeNull();
    expect(parseFrame('event: x\ndata: {"ok":true}')).toEqual({ ok: true });
  });
});
