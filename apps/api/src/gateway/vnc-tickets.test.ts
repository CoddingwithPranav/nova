import { describe, expect, it } from 'vitest';
import { VncTickets } from './vnc-tickets.js';

describe('sign-in viewer tickets', () => {
  it('opens its own session once', () => {
    const tickets = new VncTickets();
    const { ticket } = tickets.mint('gw', 's1', 'u1');
    expect(tickets.consume(ticket, 'gw', 's1')).toBe('u1');
    expect(tickets.consume(ticket, 'gw', 's1')).toBeNull();
  });

  it('never opens another session, or after a minute', () => {
    let now = 0;
    const tickets = new VncTickets(() => now);
    const a = tickets.mint('gw', 's1', 'u1').ticket;
    expect(tickets.consume(a, 'gw', 's2')).toBeNull();
    const b = tickets.mint('gw', 's1', 'u1').ticket;
    now = 61_000;
    expect(tickets.consume(b, 'gw', 's1')).toBeNull();
    expect(tickets.consume('made-up', 'gw', 's1')).toBeNull();
  });
});
