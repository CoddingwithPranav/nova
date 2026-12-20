import { defineEmailNode } from './node.js';

/**
 * Send through a personal mailbox over SMTP.
 *
 * Streams attachments straight from object storage, so a large PDF never has
 * to be held in memory.
 */
export const emailSmtpTool = defineEmailNode({
  id: 'email.smtp',
  name: 'Send Email (SMTP)',
  description: 'Send email through your own mailbox — Gmail, Fastmail, or any SMTP server.',
  providerId: 'smtp',
  credentialType: 'smtp',
  icon: 'Mail',
});

/**
 * Send through Maileroo's HTTP API.
 *
 * Usable entirely independently of the SMTP node — a lab may configure either,
 * both, or neither.
 */
export const emailMailerooTool = defineEmailNode({
  id: 'email.maileroo',
  name: 'Send Email (Maileroo)',
  description: 'Send transactional email through Maileroo.',
  providerId: 'maileroo',
  credentialType: 'maileroo',
  icon: 'Send',
  brand: 'maileroo',
});

export { defineEmailNode } from './node.js';
export * from './attachments.js';
