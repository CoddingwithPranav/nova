import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

import { apiUrl, authHeaders } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/**
 * A lab file, downloaded into the cache with the bearer header and handed to
 * the system share sheet — which is also how it is saved to the phone
 * (Files, Photos, Drive) without asking for storage permission.
 */
export async function shareArtifact(id: string, filename: string, mimeType: string): Promise<void> {
  const folder = new Directory(Paths.cache, 'shared');
  if (!folder.exists) folder.create({ intermediates: true });
  const target = new File(folder, safeName(filename));
  if (target.exists) target.delete();
  const file = await File.downloadFileAsync(apiUrl(ENDPOINTS.artifacts.content(id)), target, { headers: authHeaders() });
  if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing is not available on this device.');
  await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: filename });
}

function safeName(name: string): string {
  return name.replace(/[/\\?%*:|"<>]/g, '_').slice(0, 120) || 'file';
}
