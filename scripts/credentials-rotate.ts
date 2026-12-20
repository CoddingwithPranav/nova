/**
 * Re-seals every stored credential under the newest master key.
 *
 *     pnpm credentials:rotate
 *
 * To rotate: generate a new key, put it *first* in CREDENTIAL_MASTER_KEYS while
 * keeping the old one, run this, then remove the old key once it reports zero
 * remaining.
 *
 *     CREDENTIAL_MASTER_KEYS="v2:<new>,v1:<old>"
 *
 * Idempotent and resumable. An interrupted run leaves a table sealed under a
 * mix of keys, all of which still open, so the fix is to run it again.
 *
 * Removing the old key before this reports `remaining: 0` is not recoverable —
 * which is why it prints the remaining count rather than just "done".
 */
import { CredentialVault, loadKeyring } from '@homelab/credentials';
import { createPrismaClient } from '@homelab/db';

async function main(): Promise<void> {
  const keyring = loadKeyring();
  const prisma = createPrismaClient();
  await prisma.$connect();

  try {
    const vault = new CredentialVault(prisma, keyring);
    const total = await prisma.credential.count();

    console.log(`\n  Credential rotation`);
    console.log(`  Active key: ${keyring.activeKeyId}`);
    console.log(`  Loaded keys: ${keyring.keyIds.join(', ')}`);
    console.log(`  Credentials stored: ${total}\n`);

    const { rotated, remaining } = await vault.rotate();

    if (rotated === 0 && remaining === 0) {
      console.log(`  ✓ Nothing to do — every credential is already sealed with ${keyring.activeKeyId}.\n`);
      return;
    }

    console.log(`  ✓ Re-sealed ${rotated} credential(s) with ${keyring.activeKeyId}.`);
    if (remaining > 0) {
      // Only reachable if a row's own sealing key is no longer loaded, since
      // rotate() would otherwise have thrown.
      console.log(`  ! ${remaining} credential(s) could not be rotated. Keep every listed key loaded and run again.\n`);
      process.exitCode = 1;
      return;
    }
    console.log(`  You can now remove the older key(s) from CREDENTIAL_MASTER_KEYS.\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(`\n  Rotation failed: ${(error as Error).message}\n`);
  process.exit(1);
});
