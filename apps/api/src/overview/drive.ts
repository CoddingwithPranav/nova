import type { DriveOverview } from '@homelab/shared';

/**
 * The pure halves of the Drive card: the `about` parse and the folder
 * grouping. Kept out of the service so both are testable against captured
 * shapes rather than a live account.
 */

export interface DriveAbout {
  user?: { emailAddress?: string };
  storageQuota?: { limit?: string; usage?: string; usageInDrive?: string; usageInDriveTrash?: string };
}

/** Drive's `about` answers every byte count as a decimal string; `limit` is absent for an unlimited account. */
export function parseAbout(body: DriveAbout): NonNullable<DriveOverview['account']> {
  const quota = body.storageQuota ?? {};
  const bytes = (value: string | undefined) => (value === undefined ? 0 : Number(value) || 0);
  return {
    email: body.user?.emailAddress ?? null,
    quota: {
      used: bytes(quota.usage),
      total: quota.limit === undefined ? null : bytes(quota.limit),
      inDrive: bytes(quota.usageInDrive),
      inTrash: bytes(quota.usageInDriveTrash),
    },
  };
}

/**
 * What the archive folder holds, by the first segment of each object key —
 * `artifacts/<job>/…` and `uploads/<id>/…` are the two the lab writes, and a
 * third would be worth seeing under its own name.
 */
export function groupByPrefix(rows: Array<{ storageKey: string; bytes: bigint | number }>): DriveOverview['folder']['groups'] {
  const groups = new Map<string, { bytes: number; count: number }>();
  for (const row of rows) {
    const name = row.storageKey.split('/')[0] || '(root)';
    const group = groups.get(name) ?? { bytes: 0, count: 0 };
    group.bytes += Number(row.bytes);
    group.count += 1;
    groups.set(name, group);
  }
  return [...groups.entries()]
    .map(([name, group]) => ({ name, ...group }))
    .sort((a, b) => b.bytes - a.bytes);
}

export function folderUrl(folderId: string | null): string | null {
  return folderId ? `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}` : null;
}
