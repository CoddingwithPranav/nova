import type { ArtifactDto } from '@homelab/shared';
import { isTerminalStatus, previewKindFor } from '@homelab/shared';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ArtifactImage, KindIcon } from '@/components/media/ArtifactMedia';
import { Card, Icon, IconButton, Text } from '@/components/primitives';
import { useJob, useRun } from '@/hooks/api/nova';
import type { StartedRef } from '@/lib/nova/refs';
import { isHtmlFile } from '@/lib/visualTheme';
import { useTheme } from '@/theme';

import { ResultViewer } from './ResultViewer';

/** A result older than this is history, not news — the Results sheet still has it. */
const FRESH_MS = 30 * 60_000;

/**
 * The newest thing Nova made, popped up on the voice screen the moment it is
 * ready: a picture, a visual, a video. Tap it and it opens full screen in
 * place (`ResultViewer`); the cross puts it away until the next result. It
 * sits under the scene, never over it — an Android WebView takes every touch
 * inside its bounds.
 */
export function ResultPeek({ latest }: { latest: StartedRef | undefined }) {
  const run = useRun(latest?.runId);
  const lastJob = latest?.runId
    ? ([...(run.data?.nodeRuns ?? [])].reverse().find((node) => node.status === 'COMPLETED' && node.jobId)?.jobId ?? undefined)
    : latest?.jobId;
  const job = useJob(lastJob);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);

  const data = job.data;
  const artifacts: ArtifactDto[] = data?.artifacts ?? [];
  const runDone = !latest?.runId || (run.data && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.data.status));
  const finished = data && isTerminalStatus(data.status) && runDone;
  const fresh = data?.finishedAt ? Date.now() - Date.parse(data.finishedAt) < FRESH_MS : false;
  if (!latest || !finished || !fresh || artifacts.length === 0 || dismissed === latest.key) return null;

  return (
    <>
      <Peek artifacts={artifacts} onView={() => setViewing(0)} onDismiss={() => setDismissed(latest.key)} />
      {viewing !== null ? <ResultViewer items={artifacts} start={viewing} onClose={() => setViewing(null)} /> : null}
    </>
  );
}

function Peek({ artifacts, onView, onDismiss }: { artifacts: ArtifactDto[]; onView: () => void; onDismiss: () => void }) {
  const theme = useTheme();
  const first = artifacts[0]!;
  const kind = previewKindFor(first.mimeType, first.filename);
  const page = isHtmlFile(first.mimeType, first.filename);
  const what = page ? 'a visual' : kind === 'image' ? 'a picture' : kind === 'video' ? 'a video' : kind === 'audio' ? 'a track' : kind === 'pdf' ? 'a PDF' : 'a file';
  return (
    <Card padded={false} onPress={onView} accessibilityLabel={`View ${first.filename}`}>
      <View style={[styles.row, { gap: theme.spacing.md, padding: theme.spacing.sm }]}>
        {kind === 'image' || kind === 'video' ? (
          <ArtifactImage id={first.id} poster={kind === 'video'} style={{ width: 56, height: 56, borderRadius: theme.radius.sm }} />
        ) : (
          <View style={[styles.tile, { backgroundColor: theme.colors.panelRaised, borderRadius: theme.radius.sm }]}>
            {page ? <Icon name="color-palette-outline" size={26} color={theme.colors.signal} /> : <KindIcon kind={first.kind} />}
          </View>
        )}
        <View style={styles.flex}>
          <Text variant="bodyStrong" numberOfLines={1}>
            Nova made {what}
            {artifacts.length > 1 ? ` and ${artifacts.length - 1} more` : ''}
          </Text>
          <Text variant="caption" color="signal">
            Tap to view
          </Text>
        </View>
        <IconButton icon="close" label="Put it away" size={36} onPress={onDismiss} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, minWidth: 0 },
  tile: { width: 56, height: 56, alignItems: 'center', justifyContent: 'center' },
});
