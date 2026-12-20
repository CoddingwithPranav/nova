import type { ArtifactDto, NovaActivity } from '@homelab/shared';
import { isTerminalRunStatus, isTerminalStatus, previewKindFor } from '@homelab/shared';
import { createContext, useContext, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ArtifactAudio, ArtifactImage, KindIcon } from '@/components/media/ArtifactMedia';
import { Button, Card, Icon, Sheet, Text } from '@/components/primitives';
import { useCancelWork, useJob, useRun } from '@/hooks/api/nova';
import { duration, humanize, relativeTime } from '@/lib/format';
import type { StartedRef } from '@/lib/nova/refs';
import { isHtmlFile } from '@/lib/visualTheme';
import { useTheme, type Theme } from '@/theme';

import { ResultViewer } from './ResultViewer';
import { SaveAppPrompt } from '@/components/apps/SaveAppPrompt';

/** Opens the result viewer from any card in the sheet, however deep. */
const ViewResult = createContext<(items: ArtifactDto[], start: number) => void>(() => undefined);

/**
 * What the conversation made and did — the dashboard's Activity panel on a
 * phone: results first (newest job or run, its files playable in place), then
 * every step the agent took.
 */
export function ActivitySheet({
  visible,
  onClose,
  refs,
  activity,
}: {
  visible: boolean;
  onClose: () => void;
  refs: StartedRef[];
  activity: NovaActivity[];
}) {
  const theme = useTheme();
  const steps = [...activity].reverse();
  const [viewing, setViewing] = useState<{ items: ArtifactDto[]; start: number } | null>(null);
  return (
    <ViewResult.Provider value={(items, start) => setViewing({ items, start })}>
    <Sheet visible={visible} title="Activity" onClose={onClose}>
      {refs.length === 0 && steps.length === 0 ? (
        <Text color="dim">Nothing yet. What Nova runs, and what it makes, shows up here.</Text>
      ) : null}
      {refs.length ? (
        <Text variant="micro" color="dim">
          RESULTS
        </Text>
      ) : null}
      {refs.map((ref) => (ref.runId ? <RunResult key={ref.key} runId={ref.runId} onClose={onClose} /> : ref.jobId ? <JobResult key={ref.key} jobId={ref.jobId} onClose={onClose} /> : null))}
      {steps.length ? (
        <Text variant="micro" color="dim" style={{ marginTop: theme.spacing.sm }}>
          STEPS
        </Text>
      ) : null}
      {steps.map((step) => (
        <View key={step.callId} style={[styles.row, { gap: theme.spacing.sm }]}>
          <Icon
            name={step.declined ? 'remove-circle' : step.ok ? 'checkmark-circle' : 'close-circle'}
            size={16}
            color={step.declined ? theme.colors.state.cancelled : step.ok ? theme.colors.state.completed : theme.colors.state.failed}
          />
          <View style={styles.flex}>
            <Text variant="caption">{humanize(step.name)}</Text>
            <Text variant="caption" color="faint" numberOfLines={2}>
              {step.result || step.summary}
            </Text>
          </View>
          <Text variant="micro" color="faint">
            {duration(Date.parse(step.endedAt) - Date.parse(step.startedAt))}
          </Text>
        </View>
      ))}
    </Sheet>
    {viewing ? <ResultViewer items={viewing.items} start={viewing.start} onClose={() => setViewing(null)} /> : null}
    </ViewResult.Provider>
  );
}

function stateColor(theme: Theme, status: string): string {
  const s = theme.colors.state;
  return (
    { QUEUED: s.queued, RESERVED: s.queued, RUNNING: s.running, COMPLETED: s.completed, FAILED: s.failed, CANCELLED: s.cancelled, WAITING: s.waiting }[
      status
    ] ?? s.pending
  );
}

function StatusLine({ status, detail }: { status: string; detail?: string | null }) {
  const theme = useTheme();
  return (
    <View style={[styles.row, { gap: 6 }]}>
      <View style={[styles.dot, { backgroundColor: stateColor(theme, status) }]} />
      <Text variant="micro" color="dim">
        {status}
      </Text>
      {detail ? (
        <Text variant="micro" color="faint" numberOfLines={1} style={styles.flex}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

function JobResult({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const theme = useTheme();
  const job = useJob(jobId);
  const cancel = useCancelWork();
  const data = job.data;
  if (!data) return <Card><Text color="faint">Loading the job…</Text></Card>;
  const artifacts = data.artifacts ?? [];
  const live = !isTerminalStatus(data.status);
  return (
    <Card>
      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="bodyStrong">{humanize(data.toolId)}</Text>
        <StatusLine status={data.status} detail={live ? data.progressMessage ?? `${data.progress}%` : relativeTime(data.finishedAt)} />
        {data.error ? (
          <Text variant="caption" color="failed" numberOfLines={3}>
            {data.error}
          </Text>
        ) : null}
        <Files artifacts={artifacts} onClose={onClose} />
        {live ? <Button label="Stop this job" size="sm" variant="secondary" loading={cancel.isPending} onPress={() => cancel.mutate({ jobId })} /> : null}
      </View>
    </Card>
  );
}

function RunResult({ runId, onClose }: { runId: string; onClose: () => void }) {
  const theme = useTheme();
  const run = useRun(runId);
  const cancel = useCancelWork();
  const data = run.data;
  if (!data) return <Card><Text color="faint">Loading the run…</Text></Card>;
  const nodes = data.nodeRuns ?? [];
  const done = nodes.filter((node) => node.status === 'COMPLETED').length;
  const live = !isTerminalRunStatus(data.status);
  const lastJob = [...nodes].reverse().find((node) => node.status === 'COMPLETED' && node.jobId)?.jobId ?? undefined;
  return (
    <Card>
      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="bodyStrong">Workflow run</Text>
        <StatusLine status={data.status} detail={`${done} of ${nodes.length} steps done`} />
        {nodes.map((node) => (
          <View key={node.id} style={[styles.row, { gap: 6 }]}>
            <View style={[styles.dot, { backgroundColor: stateColor(theme, node.status) }]} />
            <Text variant="caption" color="dim" numberOfLines={1} style={styles.flex}>
              {humanize(node.toolId)}
            </Text>
          </View>
        ))}
        {lastJob ? <LastOutput jobId={lastJob} onClose={onClose} /> : null}
        {live ? <Button label="Stop this run" size="sm" variant="secondary" loading={cancel.isPending} onPress={() => cancel.mutate({ runId })} /> : null}
      </View>
    </Card>
  );
}

function LastOutput({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const job = useJob(jobId);
  return <Files artifacts={job.data?.artifacts ?? []} onClose={onClose} />;
}

function Files({ artifacts }: { artifacts: ArtifactDto[]; onClose?: () => void }) {
  const theme = useTheme();
  const view = useContext(ViewResult);
  if (!artifacts.length) return null;
  // Shown over the sheet, not instead of it: closing the viewer is back where
  // the result was, and nothing leaves the conversation.
  const open = (index: number) => setTimeout(() => view(artifacts, index), 0);
  return (
    <View style={[styles.files, { gap: theme.spacing.sm }]}>
      {artifacts.map((artifact, index) => {
        const kind = previewKindFor(artifact.mimeType, artifact.filename);
        const page = isHtmlFile(artifact.mimeType, artifact.filename);
        if (kind === 'audio') return <ArtifactAudio key={artifact.id} id={artifact.id} title={artifact.filename} />;
        return (
          <View key={artifact.id} style={{ gap: theme.spacing.xs }}>
            <Card padded={false} onPress={() => open(index)} accessibilityLabel={`View ${artifact.filename}`}>
            <View style={[styles.row, { gap: theme.spacing.md, padding: theme.spacing.sm }]}>
              {kind === 'image' || kind === 'video' ? (
                <ArtifactImage id={artifact.id} poster={kind === 'video'} style={{ width: 64, height: 64, borderRadius: theme.radius.sm }} />
              ) : (
                <View style={[styles.tile, { backgroundColor: theme.colors.panelRaised, borderRadius: theme.radius.sm }]}>
                  {page ? <Icon name="color-palette-outline" size={28} color={theme.colors.signal} /> : <KindIcon kind={artifact.kind} />}
                </View>
              )}
              <View style={styles.flex}>
                <Text variant="caption" numberOfLines={2}>
                  {artifact.filename}
                </Text>
                <Text variant="micro" color="faint">
                  {page ? 'Visual — tap to view' : kind === 'video' ? 'Video — tap to play' : kind === 'image' ? 'Image — tap to view' : kind === 'pdf' ? 'PDF' : artifact.mimeType}
                </Text>
              </View>
              <Icon name="chevron-forward" size={16} color={theme.colors.textFaint} />
            </View>
            </Card>
            <SaveAppPrompt artifact={artifact} />
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, minWidth: 0 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  files: {},
  tile: { width: 64, height: 64, alignItems: 'center', justifyContent: 'center' },
});
