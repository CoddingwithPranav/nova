import { isTerminalRunStatus, type WorkflowRunDto, type WorkflowRunStatus } from '@homelab/shared';
import { useMemo, useState } from 'react';
import { FlatList, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Button, Card, Chip, ConfirmModal, EmptyState, Sheet, Text } from '@/components/primitives';
import { useDeleteRuns, useRetryFailed, useRun, useRuns, useRunStats } from '@/hooks/api/runs';
import { duration, humanize, relativeTime } from '@/lib/format';
import { failureOf, nodeName, RUN_FILTERS, RUN_STATUS_LABEL, retrySummary } from '@/lib/runs';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

type RetryTarget = { kind: 'one'; run: WorkflowRunDto } | { kind: 'all'; runs: WorkflowRunDto[] };
type DeleteTarget = RetryTarget;

/**
 * Every workflow run, newest first (the dashboard's Runs page, on the phone).
 * A failed run is retried the way the dashboard's *Retry failed nodes* does
 * it — only the failed nodes and what depended on them, every completed
 * output kept (ADR 0022). Retrying spends quota, so it always asks first.
 * A finished run can be deleted from history; its files are kept.
 */
export default function RunsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [status, setStatus] = useState<WorkflowRunStatus | null>(null);
  const runs = useRuns(status);
  const stats = useRunStats();
  const retry = useRetryFailed();
  const remove = useDeleteRuns();
  const [toDelete, setToDelete] = useState<DeleteTarget | null>(null);
  const [confirm, setConfirm] = useState<RetryTarget | null>(null);
  const [busyAll, setBusyAll] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const rows = useMemo(() => runs.data?.pages.flatMap((page) => page.runs ?? []) ?? [], [runs.data]);
  const failedShown = rows.filter((run) => run.status === 'FAILED');

  const retryOne = (run: WorkflowRunDto) =>
    retry.mutate(run.id, {
      onSuccess: () => setNotice(`${run.workflowName}: retrying the failed nodes.`),
      onError: (error) => setNotice(`Could not retry ${run.workflowName}: ${getErrorMessage(error)}`),
    });

  // One at a time: each retry goes back through admission, and a burst of
  // them is exactly what the pacing exists to stop.
  const retryAll = async (targets: WorkflowRunDto[]) => {
    setBusyAll(true);
    const results: { ok: boolean; name: string; error?: string }[] = [];
    for (const run of targets) {
      try {
        await retry.mutateAsync(run.id);
        results.push({ ok: true, name: run.workflowName });
      } catch (error) {
        results.push({ ok: false, name: run.workflowName, error: getErrorMessage(error) });
      }
    }
    setBusyAll(false);
    setNotice(retrySummary(results));
  };

  const counts = stats.data;
  const subtitle = counts ? `${(counts.RUNNING ?? 0) + (counts.QUEUED ?? 0)} running · ${counts.FAILED ?? 0} failed · ${counts.COMPLETED ?? 0} done` : null;

  return (
    <Screen>
      <Header back menu title="Runs" subtitle={subtitle} />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.xs, paddingBottom: theme.spacing.sm }} style={styles.chips}>
        {RUN_FILTERS.map((filter) => {
          const count = filter.status ? counts?.[filter.status] : undefined;
          return (
            <Chip
              key={filter.label}
              label={count !== undefined ? `${filter.label} · ${count}` : filter.label}
              selected={status === filter.status}
              onPress={() => setStatus(filter.status)}
            />
          );
        })}
      </ScrollView>
      {status === 'FAILED' && failedShown.length > 0 ? (
        <View style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.sm, gap: theme.spacing.xs }}>
          <Button
            label={busyAll ? 'Retrying…' : `Retry all failed (${failedShown.length})`}
            size="sm"
            variant="primary"
            loading={busyAll}
            disabled={busyAll}
            onPress={() => setConfirm({ kind: 'all', runs: failedShown })}
          />
          <Button
            label={`Delete all failed (${failedShown.length})`}
            size="sm"
            variant="secondary"
            disabled={busyAll || remove.isPending}
            onPress={() => setToDelete({ kind: 'all', runs: failedShown })}
          />
        </View>
      ) : null}
      {notice ? (
        <Text variant="caption" color={notice.startsWith('Could not') || notice.includes('could not be') ? 'failed' : 'completed'} style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.sm }}>
          {notice}
        </Text>
      ) : null}
      <FlatList
        data={rows}
        keyExtractor={(run) => run.id}
        contentContainerStyle={{ padding: theme.spacing.lg, paddingTop: 0, gap: theme.spacing.md, paddingBottom: insets.bottom + theme.spacing['3xl'] }}
        refreshControl={
          <RefreshControl
            refreshing={runs.isRefetching && !runs.isFetchingNextPage}
            onRefresh={() => {
              void runs.refetch();
              void stats.refetch();
            }}
            tintColor={theme.colors.signal}
            colors={[theme.colors.signal]}
            progressBackgroundColor={theme.colors.panel}
          />
        }
        onEndReachedThreshold={0.5}
        onEndReached={() => {
          if (runs.hasNextPage && !runs.isFetchingNextPage) void runs.fetchNextPage();
        }}
        ListEmptyComponent={
          runs.isLoading ? null : runs.isError ? (
            <EmptyState icon="cloud-offline-outline" tone="error" title="The lab did not answer" message={getErrorMessage(runs.error)} action="Try again" onAction={() => void runs.refetch()} />
          ) : (
            <EmptyState icon="git-network-outline" title={status ? `No ${RUN_STATUS_LABEL[status].toLowerCase()} runs` : 'No runs yet'} />
          )
        }
        renderItem={({ item }) => (
          <RunCard
            run={item}
            retrying={retry.isPending && retry.variables === item.id}
            deleting={remove.isPending && remove.variables?.includes(item.id) === true}
            onOpen={() => setOpen(item.id)}
            onRetry={() => setConfirm({ kind: 'one', run: item })}
            onDelete={() => setToDelete({ kind: 'one', run: item })}
          />
        )}
      />
      <ConfirmModal
        visible={confirm !== null}
        title={confirm?.kind === 'all' ? `Retry ${confirm.runs.length} failed runs?` : `Retry ${confirm?.kind === 'one' ? confirm.run.workflowName : ''}?`}
        message="Re-runs the failed nodes and what depended on them. Every completed output is kept. This spends generation quota."
        confirmLabel="Retry"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const target = confirm;
          setConfirm(null);
          if (!target) return;
          setNotice(null);
          if (target.kind === 'one') retryOne(target.run);
          else void retryAll(target.runs);
        }}
      />
      <ConfirmModal
        visible={toDelete !== null}
        destructive
        title={toDelete?.kind === 'all' ? `Delete ${toDelete.runs.length} failed runs?` : `Delete ${toDelete?.kind === 'one' ? toDelete.run.workflowName : ''}?`}
        message="Removes the run from history for good. Files it made are kept in Files."
        confirmLabel="Delete"
        onCancel={() => setToDelete(null)}
        onConfirm={() => {
          const target = toDelete;
          setToDelete(null);
          if (!target) return;
          setNotice(null);
          const ids = target.kind === 'one' ? [target.run.id] : target.runs.map((run) => run.id);
          remove.mutate(ids, {
            onSuccess: (result) =>
              setNotice(result.failed ? `Deleted ${result.deleted}; ${result.failed} could not be deleted.` : `Deleted ${result.deleted} run${result.deleted === 1 ? '' : 's'}.`),
            onError: (error) => setNotice(`Could not delete: ${getErrorMessage(error)}`),
          });
        }}
      />
      <RunSheet id={open} onClose={() => setOpen(null)} />
    </Screen>
  );
}

function RunCard({
  run,
  retrying,
  deleting,
  onOpen,
  onRetry,
  onDelete,
}: {
  run: WorkflowRunDto;
  retrying: boolean;
  deleting: boolean;
  onOpen: () => void;
  onRetry: () => void;
  onDelete: () => void;
}) {
  const theme = useTheme();
  const colour = theme.colors.state[run.status.toLowerCase() as 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'];
  const failure = run.status === 'FAILED' ? failureOf(run) : null;
  return (
    <Card onPress={onOpen} accessibilityLabel={`${run.workflowName}, ${RUN_STATUS_LABEL[run.status]}`}>
      <View style={{ gap: theme.spacing.xs }}>
        <View style={[styles.row, { gap: theme.spacing.sm }]}>
          <View style={[styles.dot, { backgroundColor: colour }]} />
          <Text variant="bodyStrong" numberOfLines={1} style={styles.flex}>
            {run.workflowName}
          </Text>
        </View>
        <Text variant="caption" color="faint" numberOfLines={1}>
          {`${RUN_STATUS_LABEL[run.status]} · ${humanize(run.trigger.toLowerCase())} · ${relativeTime(run.createdAt)}${run.durationMs !== null ? ` · ${duration(run.durationMs)}` : ''}`}
        </Text>
        {failure ? (
          <>
            {failure.nodes.length ? (
              <Text variant="caption" color="failed" numberOfLines={1}>
                {`Failed: ${failure.nodes.join(', ')}`}
              </Text>
            ) : null}
            {failure.reason ? (
              <Text variant="caption" color="dim" numberOfLines={2}>
                {failure.reason}
              </Text>
            ) : null}
          </>
        ) : null}
        {isTerminalRunStatus(run.status) ? (
          <View style={[styles.row, styles.wrap, { gap: theme.spacing.sm, marginTop: theme.spacing.sm }]}>
            {failure ? (
              <Button label={retrying ? 'Retrying…' : 'Retry failed'} size="sm" variant="primary" loading={retrying} disabled={retrying || deleting} onPress={onRetry} />
            ) : null}
            <Button label={deleting ? 'Deleting…' : 'Delete'} size="sm" variant="secondary" loading={deleting} disabled={retrying || deleting} onPress={onDelete} />
          </View>
        ) : null}
      </View>
    </Card>
  );
}

/** Every node of one run, with its status and error. */
function RunSheet({ id, onClose }: { id: string | null; onClose: () => void }) {
  const theme = useTheme();
  const run = useRun(id);
  const nodes = run.data?.nodeRuns ?? [];
  return (
    <Sheet visible={id !== null} title={run.data?.workflowName ?? 'Run'} onClose={() => setTimeout(onClose, 0)} scroll>
      {run.isLoading ? (
        <Text color="dim">Loading…</Text>
      ) : run.isError ? (
        <Text color="failed">{getErrorMessage(run.error)}</Text>
      ) : (
        <View style={{ gap: theme.spacing.md }}>
          {run.data ? (
            <Text variant="caption" color="faint">
              {`${RUN_STATUS_LABEL[run.data.status]} · started ${relativeTime(run.data.createdAt)}${run.data.durationMs !== null ? ` · ${duration(run.data.durationMs)}` : ''}`}
            </Text>
          ) : null}
          {nodes.map((node) => (
            <View key={node.id} style={{ gap: 2 }}>
              <View style={[styles.row, { gap: theme.spacing.sm }]}>
                <Text variant="bodyStrong" numberOfLines={1} style={styles.flex}>
                  {nodeName(node, run.data)}
                </Text>
                <Text variant="caption" color={node.status === 'FAILED' ? 'failed' : node.status === 'COMPLETED' ? 'completed' : 'faint'}>
                  {humanize(node.status.toLowerCase())}
                </Text>
              </View>
              {node.error ? (
                <Text variant="caption" color="dim" numberOfLines={4}>
                  {node.error}
                </Text>
              ) : null}
              {node.remediation ? (
                <Text variant="caption" color="faint" numberOfLines={3}>
                  {node.remediation}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  chips: { flexGrow: 0 },
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexWrap: 'wrap' },
  flex: { flex: 1, minWidth: 0 },
  dot: { width: 8, height: 8, borderRadius: 4 },
});
