import { initialValueFor, isTerminalStatus, previewKindFor, submittableValues, type ArtifactDto, type JobDto } from '@homelab/shared';
import { isAxiosError } from 'axios';
import * as Clipboard from 'expo-clipboard';
import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { ArtifactAudio, ArtifactImage, KindIcon } from '@/components/media/ArtifactMedia';
import { ResultViewer } from '@/components/nova/ResultViewer';
import { Button, Card, EmptyState, Icon, IconButton, Sheet, Text } from '@/components/primitives';
import { SchemaForm, type FieldValues, type ObjectSchema } from '@/components/tools/SchemaForm';
import { ToolIcon } from '@/components/tools/ToolIcon';
import { useCancelToolJob, useRunTool, useTool, useToolJob, useToolJobs } from '@/hooks/api/tools';
import { shareArtifact } from '@/lib/files/share';
import { humanize, relativeTime } from '@/lib/format';
import { fieldErrorsOf } from '@/lib/tools/form';
import { splitOutput } from '@/lib/tools/output';
import { SaveAppPrompt } from '@/components/apps/SaveAppPrompt';
import { isHtmlFile } from '@/lib/visualTheme';
import { usePrefsStore } from '@/stores/prefsStore';
import { useTheme, withAlpha, type Theme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

function initialValues(schema: ObjectSchema): FieldValues {
  const required = new Set(schema.required ?? []);
  return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, property]) => [name, initialValueFor(property, required.has(name))]));
}

/**
 * One tool: its form generated from the manifest, Run, the job's progress
 * while it works, and what it made. The inputs stay after a run, so Run again
 * is one tap.
 */
export default function ToolScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams<{ id: string }>();
  const tool = useTool(id);
  const run = useRunTool();
  const cancel = useCancelToolJob();
  const noteToolRun = usePrefsStore((s) => s.noteToolRun);
  const schema = (tool.data?.inputSchema ?? {}) as ObjectSchema;
  const [values, setValues] = useState<FieldValues | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [runError, setRunError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | undefined>(undefined);
  const [history, setHistory] = useState(false);
  // Bumped when a past run's inputs are put back, so fields holding their own text remount.
  const [formKey, setFormKey] = useState(0);
  const scroll = useRef<ScrollView>(null);
  const job = useToolJob(jobId);

  // The form starts once the manifest is here — from the list's cache, usually at once.
  useEffect(() => {
    if (tool.data && values === null) setValues(initialValues(tool.data.inputSchema as ObjectSchema));
  }, [tool.data, values]);

  const fields = useMemo(() => Object.entries(schema.properties ?? {}) as Array<[string, unknown]>, [schema.properties]);
  const onChange = useCallback((field: string, value: unknown) => {
    setValues((previous) => ({ ...(previous ?? {}), [field]: value }));
    setErrors((previous) => {
      if (!previous[field]) return previous;
      const next = { ...previous };
      delete next[field];
      return next;
    });
  }, []);

  const live = Boolean(job.data && !isTerminalStatus(job.data.status)) || run.isPending;

  async function start() {
    if (!tool.data || !values) return;
    setRunError(null);
    setErrors({});
    try {
      const created = await run.mutateAsync({ toolId: tool.data.id, input: submittableValues(fields, values) });
      noteToolRun(tool.data.id);
      setJobId(created.id);
      setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 250);
    } catch (cause) {
      const body = isAxiosError(cause) ? cause.response?.data : undefined;
      const perField = fieldErrorsOf(body);
      setErrors(perField);
      setRunError(Object.keys(perField).length ? 'Some fields need attention.' : getErrorMessage(cause, 'The tool could not start.'));
    }
  }

  if (tool.isError && !tool.data) {
    return (
      <Screen>
        <Header back title="Tool" />
        <EmptyState icon="cloud-offline-outline" tone="error" title="Could not open this tool" message={getErrorMessage(tool.error)} action="Try again" onAction={() => void tool.refetch()} />
      </Screen>
    );
  }
  if (!tool.data || !values) {
    return (
      <Screen>
        <Header back title="Tool" />
      </Screen>
    );
  }

  const data = tool.data;
  const brandValue = data.node.brandField ? values[data.node.brandField] : undefined;
  const brand = typeof brandValue === 'string' && brandValue ? brandValue : data.node.brand;
  const health = data.health?.status === 'UNAVAILABLE' || data.health?.status === 'DEGRADED' ? data.health : null;
  const empty = !Object.keys(schema.properties ?? {}).length;

  return (
    <Screen>
      <Header back title={data.node.label || data.name} subtitle={humanize(data.category)} right={<IconButton icon="time-outline" label="Past runs" onPress={() => setHistory(true)} />} />
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView ref={scroll} contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.lg, paddingBottom: theme.spacing['3xl'] }} keyboardShouldPersistTaps="handled">
          <View style={[styles.row, { gap: theme.spacing.md }]}>
            <ToolIcon icon={data.node.icon} category={data.category} brand={brand} size={56} />
            <Text color="dim" style={styles.flex}>
              {data.description}
            </Text>
          </View>
          {health ? (
            <Card>
              <View style={[styles.row, { gap: theme.spacing.sm }]}>
                <Icon name="warning-outline" size={18} color={health.status === 'UNAVAILABLE' ? theme.colors.state.failed : theme.colors.state.waiting} />
                <Text variant="caption" color="dim" style={styles.flex}>
                  {health.status === 'UNAVAILABLE' ? 'Unavailable' : 'Degraded'}
                  {health.message ? ` — ${health.message}` : ''}
                </Text>
              </View>
            </Card>
          ) : null}

          {empty ? <Text color="faint">This tool needs no input. Run it.</Text> : <SchemaForm key={formKey} schema={schema} values={values} errors={errors} onChange={onChange} />}

          {runError ? (
            <Text variant="caption" color="failed">
              {runError}
            </Text>
          ) : null}

          {jobId ? <JobPanel jobId={jobId} /> : null}
        </ScrollView>
      </KeyboardAvoidingView>

      <View style={[styles.bar, { paddingHorizontal: theme.spacing.lg, paddingTop: theme.spacing.md, paddingBottom: Math.max(insets.bottom, theme.spacing.md), borderTopColor: theme.colors.glass.border, backgroundColor: theme.colors.glass.fillRaised, gap: theme.spacing.sm }]}>
        {live && jobId ? (
          <Button label="Stop" variant="secondary" style={styles.flex} loading={cancel.isPending} onPress={() => cancel.mutate(jobId)} />
        ) : null}
        <Button
          label={run.isPending ? 'Starting…' : live ? 'Working…' : jobId ? 'Run again' : 'Run'}
          style={styles.grow}
          loading={run.isPending}
          disabled={live}
          leftIcon={live ? undefined : <Icon name={jobId ? 'refresh' : 'play'} size={18} color={theme.colors.onSignal} />}
          onPress={() => void start()}
        />
      </View>

      <RunsSheet
        visible={history}
        toolId={data.id}
        onClose={() => setHistory(false)}
        onOpen={(past) => {
          setJobId(past.id);
          setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 250);
        }}
        onReuse={(past) => {
          if (past.input && typeof past.input === 'object') {
            setValues({ ...initialValues(schema), ...(past.input as FieldValues) });
            setErrors({});
            setFormKey((key) => key + 1);
          }
        }}
      />
    </Screen>
  );
}

function stateColor(theme: Theme, status: string): string {
  const s = theme.colors.state;
  return (
    { QUEUED: s.queued, RESERVED: s.queued, RUNNING: s.running, COMPLETED: s.completed, FAILED: s.failed, CANCELLED: s.cancelled, WAITING: s.waiting }[status] ?? s.pending
  );
}

const STATUS_WORDS: Record<string, string> = {
  QUEUED: 'Waiting its turn',
  RESERVED: 'Starting',
  RUNNING: 'Working',
  COMPLETED: 'Done',
  FAILED: 'Failed',
  CANCELLED: 'Stopped',
  WAITING: 'Waiting',
};

/** Why a queued job is not running yet — the lab's hold reason, or its slot. */
function holdOf(job: JobDto): string | null {
  if (job.status !== 'QUEUED') return null;
  if (job.outageSince) return `Waiting for the provider to come back (since ${relativeTime(job.outageSince)}).`;
  if (job.blockedReason) return job.blockedReason;
  if (job.scheduledFor && Date.parse(job.scheduledFor) > Date.now()) return `Held until ${new Date(job.scheduledFor).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
  return null;
}

/** The job this screen started: progress while it works, then what it made. */
function JobPanel({ jobId }: { jobId: string }) {
  const theme = useTheme();
  const c = theme.colors;
  const job = useToolJob(jobId);
  const [viewing, setViewing] = useState<number | null>(null);
  const data = job.data;
  if (!data) {
    return (
      <Card>
        <Text color="faint">Starting…</Text>
      </Card>
    );
  }
  const live = !isTerminalStatus(data.status);
  const artifacts = data.artifacts ?? [];
  const visual = artifacts.filter((artifact) => previewKindFor(artifact.mimeType, artifact.filename) !== 'audio');
  const output = data.status === 'COMPLETED' ? splitOutput(data.output) : { texts: [], data: null };
  const hold = holdOf(data);
  const colour = stateColor(theme, data.status);

  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        <View style={[styles.row, { gap: theme.spacing.sm }]}>
          <View style={[styles.dot, { backgroundColor: colour }]} />
          <Text variant="bodyStrong" style={styles.flex}>
            {STATUS_WORDS[data.status] ?? humanize(data.status)}
          </Text>
          <Text variant="micro" color="faint">
            {live ? `${data.progress}%` : relativeTime(data.finishedAt ?? data.createdAt)}
          </Text>
        </View>
        {live ? (
          <View style={[styles.track, { backgroundColor: c.line }]}>
            <View style={[styles.fill, { width: `${Math.max(3, data.progress)}%`, backgroundColor: colour }]} />
          </View>
        ) : null}
        {live && (data.progressMessage || hold) ? (
          <Text variant="caption" color="dim">
            {data.progressMessage ?? hold}
          </Text>
        ) : null}
        {data.error ? (
          <View style={[styles.errorBox, { gap: 4, padding: theme.spacing.md, borderRadius: theme.radius.md, backgroundColor: withAlpha(c.state.failed, 0.1) }]}>
            <Text variant="caption" color="failed">
              {data.error}
            </Text>
            {data.remediation ? (
              <Text variant="caption" color="dim">
                {data.remediation}
              </Text>
            ) : null}
          </View>
        ) : null}

        {artifacts
          .filter((artifact) => previewKindFor(artifact.mimeType, artifact.filename) === 'audio')
          .map((artifact) => (
            <View key={artifact.id} style={{ gap: theme.spacing.xs }}>
              <ArtifactAudio id={artifact.id} title={artifact.filename} />
              <ShareButton artifact={artifact} />
            </View>
          ))}
        {visual.map((artifact, index) => (
          <FileResult key={artifact.id} artifact={artifact} onOpen={() => setTimeout(() => setViewing(index), 0)} />
        ))}
        {output.texts.map((entry) => (
          <TextResult key={entry.key} label={humanize(entry.key)} text={entry.text} />
        ))}
        {output.data ? <DataResult data={output.data} /> : null}
        {data.status === 'COMPLETED' && !artifacts.length && !output.texts.length && !output.data ? (
          <Text variant="caption" color="faint">
            Finished, with nothing to show.
          </Text>
        ) : null}
      </View>
      {viewing !== null ? <ResultViewer items={visual} start={viewing} onClose={() => setViewing(null)} /> : null}
    </Card>
  );
}

function FileResult({ artifact, onOpen }: { artifact: ArtifactDto; onOpen: () => void }) {
  const theme = useTheme();
  const kind = previewKindFor(artifact.mimeType, artifact.filename);
  const page = isHtmlFile(artifact.mimeType, artifact.filename);
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <Card padded={false} onPress={onOpen} accessibilityLabel={`View ${artifact.filename}`}>
        {kind === 'image' || kind === 'video' ? (
          <View>
            <ArtifactImage id={artifact.id} poster={kind === 'video'} fit="contain" style={{ width: '100%', aspectRatio: 1, borderRadius: theme.radius.lg }} />
            {kind === 'video' ? (
              <View style={[styles.play, { backgroundColor: theme.colors.scrim }]}>
                <Icon name="play" size={26} color={theme.colors.text} />
              </View>
            ) : null}
          </View>
        ) : (
          <View style={[styles.row, { gap: theme.spacing.md, padding: theme.spacing.md }]}>
            {page ? <Icon name="color-palette-outline" size={28} color={theme.colors.signal} /> : <KindIcon kind={artifact.kind} />}
            <View style={styles.flex}>
              <Text variant="caption" numberOfLines={2}>
                {artifact.filename}
              </Text>
              <Text variant="micro" color="faint">
                {page ? 'Tap to view' : artifact.mimeType}
              </Text>
            </View>
            <Icon name="chevron-forward" size={16} color={theme.colors.textFaint} />
          </View>
        )}
      </Card>
      <SaveAppPrompt artifact={artifact} />
      <ShareButton artifact={artifact} />
    </View>
  );
}

function ShareButton({ artifact }: { artifact: ArtifactDto }) {
  const theme = useTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <View style={{ gap: 4 }}>
      <Button
        label="Share or save"
        variant="ghost"
        size="sm"
        loading={busy}
        leftIcon={<Icon name="share-outline" size={16} color={theme.colors.text} />}
        onPress={() => {
          setBusy(true);
          setError(null);
          shareArtifact(artifact.id, artifact.filename, artifact.mimeType)
            .catch((cause: unknown) => setError(getErrorMessage(cause, 'Could not share the file.')))
            .finally(() => setBusy(false));
        }}
      />
      {error ? (
        <Text variant="caption" color="failed">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function TextResult({ label, text }: { label: string; text: string }) {
  const theme = useTheme();
  const c = theme.colors;
  const [copied, setCopied] = useState(false);
  return (
    <View style={[styles.block, { gap: theme.spacing.sm, padding: theme.spacing.md, borderRadius: theme.radius.md, borderColor: c.line, backgroundColor: c.ink }]}>
      <View style={styles.row}>
        <Text variant="micro" color="dim" style={styles.flex}>
          {label.toUpperCase()}
        </Text>
        <Button
          label={copied ? 'Copied' : 'Copy'}
          variant="ghost"
          size="sm"
          onPress={() => {
            void Clipboard.setStringAsync(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        />
      </View>
      <Text selectable>{text}</Text>
    </View>
  );
}

function DataResult({ data }: { data: Record<string, unknown> }) {
  const theme = useTheme();
  const c = theme.colors;
  const [open, setOpen] = useState(Object.keys(data).length <= 4);
  const json = JSON.stringify(data, null, 2);
  return (
    <View style={[styles.block, { gap: theme.spacing.sm, padding: theme.spacing.md, borderRadius: theme.radius.md, borderColor: c.line, backgroundColor: c.ink }]}>
      <View style={styles.row}>
        <Text variant="micro" color="dim" style={styles.flex}>
          DETAILS
        </Text>
        <Button label={open ? 'Hide' : 'Show'} variant="ghost" size="sm" onPress={() => setOpen(!open)} />
      </View>
      {open ? (
        <Text selectable variant="caption" style={{ fontFamily: Platform.select({ android: 'monospace', default: 'Menlo' }) }}>
          {json.length > 20_000 ? `${json.slice(0, 20_000)}\n…` : json}
        </Text>
      ) : null}
    </View>
  );
}

/** This tool's recent jobs — open one's result, or put its inputs back in the form. */
function RunsSheet({ visible, toolId, onClose, onOpen, onReuse }: { visible: boolean; toolId: string; onClose: () => void; onOpen: (job: JobDto) => void; onReuse: (job: JobDto) => void }) {
  const theme = useTheme();
  const jobs = useToolJobs(visible ? toolId : undefined);
  const list = jobs.data ?? [];
  return (
    <Sheet visible={visible} title="Past runs" onClose={onClose}>
      {jobs.isLoading ? <Text color="faint">Loading…</Text> : null}
      {!jobs.isLoading && !list.length ? <Text color="faint">This tool has not run yet.</Text> : null}
      {list.map((job) => (
        <Card key={job.id}>
          <View style={{ gap: theme.spacing.sm }}>
            <View style={[styles.row, { gap: theme.spacing.sm }]}>
              <View style={[styles.dot, { backgroundColor: stateColor(theme, job.status) }]} />
              <Text variant="caption" style={styles.flex}>
                {STATUS_WORDS[job.status] ?? job.status}
              </Text>
              <Text variant="micro" color="faint">
                {relativeTime(job.createdAt)}
              </Text>
            </View>
            {job.error ? (
              <Text variant="caption" color="faint" numberOfLines={2}>
                {job.error}
              </Text>
            ) : null}
            <View style={[styles.row, { gap: theme.spacing.sm }]}>
              <Button label="Open" variant="secondary" size="sm" style={styles.flex} onPress={() => { onOpen(job); setTimeout(onClose, 0); }} />
              <Button label="Use these inputs" variant="ghost" size="sm" style={styles.flex} onPress={() => { onReuse(job); setTimeout(onClose, 0); }} />
            </View>
          </View>
        </Card>
      ))}
      <View style={{ height: theme.spacing.sm }} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  grow: { flex: 2 },
  row: { flexDirection: 'row', alignItems: 'center' },
  bar: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth },
  dot: { width: 10, height: 10, borderRadius: 5 },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  fill: { height: 6 },
  errorBox: {},
  block: { borderWidth: 1 },
  play: { position: 'absolute', alignSelf: 'center', top: '42%', width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
});
