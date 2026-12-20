import { mailerooProvider } from './maileroo.js';
import { smtpProvider } from './smtp.js';
import type { EmailProvider } from './provider.js';

export * from './provider.js';
export { smtpProvider } from './smtp.js';
export { mailerooProvider } from './maileroo.js';

export const EMAIL_PROVIDERS: readonly EmailProvider[] = [smtpProvider, mailerooProvider];

export function emailProvider(id: string): EmailProvider | undefined {
  return EMAIL_PROVIDERS.find((provider) => provider.id === id);
}
