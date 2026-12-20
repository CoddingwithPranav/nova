import { CredentialMark } from '../brand/brand-mark';

/**
 * Provider marks for the integrations panel and the credential selector.
 *
 * Kept as a name because that is what the integrations panel calls it, but the
 * marks themselves live in one place now — `components/brand/brand-mark.tsx`,
 * shared with the automation canvas. A credential type's `icon` and a tool's
 * `node.brand` are the same vocabulary, so a Kaggle credential and a Kaggle
 * node wear the same mark with nothing to keep in step.
 *
 * This file used to hold two hand-drawn geometric marks and a lucide fallback,
 * which meant thirteen of the twenty credential types rendered a generic key.
 */
export function ProviderIcon({ icon, className = 'size-4' }: { icon: string; className?: string }) {
  return <CredentialMark icon={icon} className={className} />;
}
