import { randomBytes } from 'node:crypto';

/**
 * One-time tickets for the sign-in viewer's socket (docs/mobile.md).
 *
 * The bridge normally checks the Better Auth session on the upgrade, but a
 * phone's WebView cannot put the bearer header on a WebSocket. So the app —
 * which can make an authenticated request — asks for a ticket naming the
 * session, and the page connects with `?ticket=`. Single use, sixty seconds,
 * bound to that credential and session, and in memory: a ticket outliving a
 * restart would outlive the display session it names anyway.
 */
const TTL_MS = 60_000;

interface Ticket {
  credentialId: string;
  sessionId: string;
  userId: string;
  expiresAt: number;
}

export class VncTickets {
  private readonly tickets = new Map<string, Ticket>();

  constructor(private readonly now: () => number = Date.now) {}

  mint(credentialId: string, sessionId: string, userId: string): { ticket: string; expiresAt: number } {
    this.sweep();
    const ticket = randomBytes(24).toString('base64url');
    const expiresAt = this.now() + TTL_MS;
    this.tickets.set(ticket, { credentialId, sessionId, userId, expiresAt });
    return { ticket, expiresAt };
  }

  /** The user the ticket was minted for, once, if it names this session and has not expired. */
  consume(ticket: string, credentialId: string, sessionId: string): string | null {
    const found = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!found || found.expiresAt < this.now() || found.credentialId !== credentialId || found.sessionId !== sessionId) return null;
    return found.userId;
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, value] of this.tickets) if (value.expiresAt < now) this.tickets.delete(key);
  }
}

/** The API's one store — the bridge and the controller share it. */
export const vncTickets = new VncTickets();
