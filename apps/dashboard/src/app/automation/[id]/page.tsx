'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CircleAlert, Clock, Play, Save } from 'lucide-react';
import type { UnresolvedBinding, WorkflowGraph } from '@homelab/shared';
import { EMPTY_GRAPH } from '@homelab/shared';
import { ApiError, api, type GraphProblem } from '@/lib/api';
import { WorkflowCanvas } from '@/components/flow/workflow-canvas';
import { SchedulePanel } from '@/components/schedules/schedule-panel';
import { ScheduleBadge } from '@/components/schedules/schedule-badge';
import { useGraphHistory } from '@/components/flow/use-graph-history';
import { useConfirm } from '@/components/ui/confirm';

/**
 * The workflow editor.
 *
 * The graph in the history hook is the document; the canvas is a view of it.
 * Saving serialises that document into a new immutable version, so what runs
 * is always what was saved rather than whatever the canvas happened to hold
 * (§47).
 */
export default function WorkflowEditorPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();

  const workflow = useQuery({
    queryKey: ['workflow', id],
    queryFn: () => api.workflows.get(id),
  });
  const tools = useQuery({ queryKey: ['tools'], queryFn: api.tools.list });

  const history = useGraphHistory(EMPTY_GRAPH);
  const [name, setName] = useState('');
  /**
   * The name as last persisted.
   *
   * `history.dirty` tracks the graph only, so renaming a workflow left the
   * Save button disabled and the change silently unsaved. Comparing against
   * the saved value is what makes a rename a real edit.
   */
  const [savedName, setSavedName] = useState('');
  const [problems, setProblems] = useState<GraphProblem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  /** The last node test's job, shown in the panel under the canvas. */
  const [test, setTest] = useState<{
    jobId: string;
    nodeId: string;
    unresolved: readonly UnresolvedBinding[];
  } | null>(null);
  const [schedulesOpen, setSchedulesOpen] = useState(false);

  const { reset } = history;
  const loadedVersion = workflow.data?.version;

  /** Either the graph or the name differs from what is stored. */
  const dirty = history.dirty || (savedName !== '' && name !== savedName);

  // Reload the document only when a different saved version arrives, so a
  // background refetch cannot discard edits in progress.
  useEffect(() => {
    if (!workflow.data) return;
    reset(workflow.data.graph);
    setName(workflow.data.name);
    setSavedName(workflow.data.name);
  }, [workflow.data?.id, loadedVersion, reset, workflow.data]);

  /**
   * Warns before leaving with unsaved work.
   *
   * Nothing here autosaves — that is deliberate — so a closed tab is a lost
   * edit unless the browser asks. The text is the browser's own; a custom
   * string has been ignored for years.
   */
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  // Validate as the graph changes, debounced — the point is to catch a broken
  // binding while you are looking at it, not to lint on every keystroke.
  useEffect(() => {
    if (history.graph.nodes.length === 0) {
      setProblems([]);
      return;
    }
    const timer = setTimeout(() => {
      void api.workflows
        .validate(history.graph)
        .then((result) => setProblems(result.problems))
        .catch(() => undefined);
    }, 400);
    return () => clearTimeout(timer);
  }, [history.graph]);

  const save = useMutation({
    mutationFn: (graph: WorkflowGraph) => api.workflows.update(id, { name, graph }),
    onSuccess: (updated) => {
      setError(null);
      history.markClean();
      setSavedName(updated.name);
      queryClient.setQueryData(['workflow', id], updated);
      void queryClient.invalidateQueries({ queryKey: ['workflows'] });
    },
    onError: (cause: unknown) => setError(describeError(cause)),
  });

  const confirm = useConfirm();
  const run = useMutation({
    mutationFn: async (onlyNodeId?: string) => {
      // A publisher whose account is already at its daily limit will be
      // skipped when the run gets there (ADR 0026) — said before, not after.
      const preview = await api.workflows.publishingPreview(id).catch(() => []);
      const warnings = preview.map((entry) => entry.warning).filter((warning): warning is string => Boolean(warning));
      if (warnings.length > 0) {
        const confirmed = await confirm({
          title: 'Some posts will be skipped today',
          confirmLabel: 'Run anyway',
          body: (
            <>
              {warnings.map((warning) => (
                <span key={warning} className="mb-2 block">
                  {warning}
                </span>
              ))}
              <span className="block text-xs text-text-faint">
                The other platforms still post. Raise the account&apos;s limit in Settings → Publishing to post more today.
              </span>
            </>
          ),
        });
        if (!confirmed) return null;
      }
      return api.workflows.run(id, onlyNodeId ? { onlyNodeId } : {});
    },
    onSuccess: (result) => {
      if (result) router.push(`/runs/${result.runId}`);
    },
    onError: (cause: unknown) => setError(describeError(cause)),
  });

  /**
   * Runs one node and nothing else.
   *
   * Deliberately not `run` with a node id — that executes the node's ancestors
   * too, off a saved version, as a whole WorkflowRun. This posts the node as
   * it is on the canvas and gets back an ordinary job, so an unattached node
   * being tested for its JSON does exactly one thing (ADR 0017).
   */
  const testNode = useMutation({
    mutationFn: (nodeId: string) => {
      const node = history.graph.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) throw new Error('That node is no longer on the canvas');
      return api.workflows.testNode(id, node);
    },
    onMutate: (nodeId) => {
      setError(null);
      setTestingNodeId(nodeId);
    },
    onSuccess: (result, nodeId) => setTest({ jobId: result.jobId, nodeId, unresolved: result.unresolved }),
    onError: (cause: unknown) => setError(describeError(cause)),
    onSettled: () => setTestingNodeId(null),
  });

  // A run always executes the *saved* version, so an unsaved edit would run
  // something other than what is on screen. Saving first removes that trap.
  // A node test does not need this: it runs what is in the request body.
  const saveThenRun = async (onlyNodeId?: string): Promise<void> => {
    setError(null);
    if (dirty) {
      try {
        await save.mutateAsync(history.graph);
      } catch {
        return;
      }
    }
    run.mutate(onlyNodeId);
  };

  const blocking = problems.filter((problem) => !problem.field || problem.nodeId);
  const canRun = history.graph.nodes.length > 0 && problems.length === 0;

  return (
    <div className="panel flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex flex-wrap items-center gap-3 border-b border-line-bright/30 px-4 py-2.5">
        <Link
          href="/automation"
          aria-label="Back to workflows"
          className="text-text-faint transition-colors hover:text-text"
        >
          <ArrowLeft size={16} strokeWidth={1.75} />
        </Link>

        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-label="Workflow name"
          className="min-w-0 flex-1 rounded-xl border border-transparent bg-transparent px-2 py-1 font-display text-sm font-medium text-text hover:border-line focus:border-signal focus:outline-none"
        />

        <div className="flex items-center gap-2">
          {/* Spec §13: the schedule is visible in the editor header, and
              opening it does not require leaving the canvas. */}
          <ScheduleBadge schedule={workflow.data?.schedule ?? null} />
          <button
            type="button"
            onClick={() => setSchedulesOpen((open) => !open)}
            title="Schedules"
            aria-label="Schedules"
            aria-pressed={schedulesOpen}
            className={`grid size-9 shrink-0 place-items-center rounded-full border text-[11px] transition-colors ${ schedulesOpen ? 'border-signal text-signal' : 'border-line-bright/50 text-text-dim hover:border-signal hover:text-signal' }`}
          >
            <Clock size={13} strokeWidth={1.75} />
          </button>

          {problems.length > 0 ? (
            <span
              className="flex items-center gap-1.5 text-[11px] text-state-failed"
              title={problems.map((problem) => problem.message).join('\n')}
            >
              <CircleAlert size={12} strokeWidth={1.75} />
              {problems.length} {problems.length === 1 ? 'problem' : 'problems'}
            </span>
          ) : dirty ? (
            <span className="flex items-center gap-1.5 text-[11px] text-state-cancelled">
              {/* A filled dot, the convention every editor uses for an unsaved
                  document — the previous bare word read as a status, not a
                  warning. */}
              <span
                aria-hidden
                className="inline-block h-1.5 w-1.5 rounded-full bg-state-cancelled"
              />
              Unsaved
            </span>
          ) : (
            <span className="text-[11px] text-text-faint">v{loadedVersion ?? 1}</span>
          )}

          <button
            type="button"
            onClick={() => save.mutate(history.graph)}
            disabled={save.isPending || !dirty}
            className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
          >
            <Save size={13} strokeWidth={1.75} />
            {save.isPending ? 'Saving…' : 'Save'}
          </button>

          <button
            type="button"
            onClick={() => void saveThenRun()}
            disabled={!canRun || run.isPending || save.isPending}
            title={canRun ? undefined : 'Fix the problems above before running'}
            className="flex items-center gap-1.5 rounded-full bg-signal px-3 py-1.5 text-xs font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            <Play size={13} strokeWidth={2} />
            {run.isPending ? 'Starting…' : 'Run'}
          </button>
        </div>
      </header>

      {error ? (
        <p className="border-b border-state-failed/30 bg-state-failed/5 px-4 py-2 font-code text-[11px] whitespace-pre-wrap text-state-failed">
          {error}
        </p>
      ) : null}

      {blocking.length > 0 ? (
        <ul className="max-h-24 overflow-y-auto border-b border-line bg-panel px-4 py-1.5">
          {blocking.slice(0, 6).map((problem, index) => (
            <li key={`${problem.nodeId}-${index}`} className="text-[11px] text-state-failed">
              {problem.nodeId ? (
                <span className="text-text-faint">{problem.nodeId}: </span>
              ) : null}
              {problem.message}
            </li>
          ))}
        </ul>
      ) : null}

      {workflow.isPending || tools.isPending ? (
        <p className="eyebrow pulse p-6">Loading workflow</p>
      ) : (
        <div className="relative flex min-h-0 flex-1">
          <div className="min-w-0 flex-1">
            <WorkflowCanvas
              workflowId={id}
              history={history}
              tools={tools.data ?? []}
              problems={problems}
              testingNodeId={testingNodeId}
              onTestNode={(nodeId) => testNode.mutate(nodeId)}
              onRunBranch={(nodeId) => void saveThenRun(nodeId)}
              test={test}
              onCloseTest={() => setTest(null)}
            />
          </div>

          {schedulesOpen ? (
            <aside className="absolute inset-y-0 right-0 z-20 w-full max-w-80 shrink-0 overflow-y-auto border-l border-line bg-ink p-3 md:static md:w-80">
              <SchedulePanel workflowId={id} />
            </aside>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * Surfaces the API's per-node validation issues rather than a bare 400.
 *
 * Only `POST /workflows/:id` sends `GraphProblem[]` issues (`{nodeId,
 * message}`). `POST /workflows/:id/nodes/:nodeId/test` reuses the same
 * `issues` field for a different shape — `UnresolvedBinding[]`
 * (`{field, fromNode, path, reason}`) — when a bound field has no recorded
 * upstream output yet. Mapping every `issues` array as if it were the first
 * shape read `nodeId`/`message` off objects that do not have them, silently
 * producing a string of `undefined`s that `Array.join` collapses to empty —
 * so the Test button looked like it did nothing at all instead of explaining
 * that the upstream node needs to run once first. The guard below only takes
 * the `GraphProblem` branch when the issues actually look like one; anything
 * else falls back to `cause.message`, which is where the API already put the
 * human-readable reason.
 */
function describeError(cause: unknown): string {
  if (!(cause instanceof ApiError)) {
    return cause instanceof Error ? cause.message : 'Something went wrong.';
  }

  const issues = cause.issues as GraphProblem[] | undefined;
  if (
    Array.isArray(issues) &&
    issues.length > 0 &&
    issues.every((issue) => typeof issue?.message === 'string')
  ) {
    return issues
      .slice(0, 5)
      .map((issue) => (issue.nodeId ? `${issue.nodeId}: ${issue.message}` : issue.message))
      .join('\n');
  }
  return cause.message;
}
