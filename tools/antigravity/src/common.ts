/**
 * The Antigravity nodes' shared pieces — which now live in the transport.
 *
 * `resolveAccount`, `classified` and the credential field moved into
 * `@homelab/antigravity` when the idea, insights and trends nodes started
 * asking Antigravity too: a tool may not depend on another tool, so the one
 * copy has to sit in the provider package. This file stays as the import both
 * nodes here already use, and as the place the tool-only bits live.
 */
export {
  antigravityCredentialField,
  classified,
  resolveAccount,
  unprobedHealth,
} from '@homelab/antigravity';
