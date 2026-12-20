import {
  isTerminalRunStatus,
  TERMINAL_NODE_RUN_STATUSES,
  type ApprovalDto,
  type ContentIdea,
  type IdeasList,
  type IdeaStatus,
  type IdeaTopicsView,
  type ImportReelResult,
  type ResearchIdeasResult,
  type WorkflowRunDto,
} from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/**
 * The Idea studio on the phone (docs/mobile.md addendum). Reading matter,
 * same as the web: nothing here queues a render on its own
 * (docs/growth-loop.md). The web's storyboard editor and the asset-based
 * "New idea" dialog are not ported here — this is the list, the detail, the
 * status actions, and "Make something inspired by this Reel" with its
 * side-by-side comparison, which is what the phone was built for first.
 */

export function useIdeaTopics() {
  return useQuery({
    queryKey: ['ideas', 'topics'],
    queryFn: async () => (await apiClient.get<IdeaTopicsView>(ENDPOINTS.ideas.topics)).data,
    refetchInterval: 60_000,
  });
}

export function useIdeas(nicheKey: string | undefined, status: IdeaStatus[]) {
  return useQuery({
    queryKey: ['ideas', 'list', nicheKey, status.join(',')],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (nicheKey) params.set('niche', nicheKey);
      for (const s of status) params.append('status', s);
      params.set('limit', '200');
      const { data } = await apiClient.get<IdeasList>(`${ENDPOINTS.ideas.list}?${params.toString()}`);
      return data;
    },
  });
}

/** Every status, so a reel import that was later used or dismissed still shows in its history. */
const EVERY_STATUS: IdeaStatus[] = ['NEW', 'SAVED', 'DISMISSED', 'USED'];

/**
 * The Ideas tab's own list (docs/mobile.md addendum, operator's call
 * 2026-10-11): every Reel-vs-AI-similar pair, newest first, across every
 * topic. `GET /ideas` has no `origin` filter server-side, so this reads
 * every status and filters client-side — the same place `import-reel.tsx`
 * already reads `idea.origin === 'reel-inspired'`.
 */
export function useReelImports() {
  const query = useIdeas(undefined, EVERY_STATUS);
  const ideas = (query.data?.ideas ?? [])
    .filter((idea) => idea.origin === 'reel-inspired')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { ...query, ideas };
}

export function useIdea(id: string | undefined) {
  return useQuery({
    queryKey: ['ideas', 'detail', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<ContentIdea>(ENDPOINTS.ideas.detail(id!))).data,
  });
}

export function useSetIdeaStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, status }: { id: string; status: IdeaStatus }) =>
      (await apiClient.post<ContentIdea>(ENDPOINTS.ideas.setStatus(id), { status })).data,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['ideas'] }),
  });
}

export function useResearchNow() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (nicheKey?: string) =>
      (await apiClient.post<ResearchIdeasResult>(ENDPOINTS.ideas.research, nicheKey ? { nicheKey } : {})).data,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['ideas'] }),
  });
}

export function useImportReel() {
  return useMutation({
    mutationFn: async ({ nicheKey, url }: { nicheKey?: string; url: string }) =>
      (await apiClient.post<ImportReelResult>(ENDPOINTS.ideas.importReel, { ...(nicheKey ? { nicheKey } : {}), url })).data,
  });
}

/** Polls one run until it settles — the same wait "Research now" and the dashboard's Reel-import dialog use. */
export function useRunStatus(runId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['runs', 'detail', runId],
    enabled: Boolean(runId) && enabled,
    queryFn: async () => (await apiClient.get<WorkflowRunDto>(ENDPOINTS.runs.detail(runId!))).data,
    refetchInterval: 3000,
  });
}

/**
 * The video a reel-inspired idea's own run is making: a live completion
 * percentage (completed node runs over the graph's own node count — the
 * detail endpoint carries both) while it renders, then the finished clip
 * itself — read off that run's `reel-review` approval, the same video the
 * Review tab shows, once the run settles. Stops polling once the run is
 * terminal; the approval read only fires once it actually completed.
 */
export function useInspiredReel(idea: Pick<ContentIdea, 'inspiredRunId'> | undefined) {
  const runId = idea?.inspiredRunId ?? undefined;
  const run = useQuery({
    queryKey: ['runs', 'detail', runId],
    enabled: Boolean(runId),
    queryFn: async () => (await apiClient.get<WorkflowRunDto>(ENDPOINTS.runs.detail(runId!))).data,
    refetchInterval: (query) => (query.state.data && isTerminalRunStatus(query.state.data.status) ? false : 4000),
  });
  const completed = run.data?.status === 'COMPLETED';
  const approval = useQuery({
    queryKey: ['approvals', 'for-run', runId],
    enabled: Boolean(runId) && completed,
    queryFn: async () => {
      const { data } = await apiClient.get<ApprovalDto[]>(ENDPOINTS.approvals.list, { params: { workflowRunId: runId, all: true } });
      const list = Array.isArray(data) ? data : [];
      return list.find((a) => a.nodeId === 'reel-review') ?? list[0] ?? null;
    },
  });
  const total = run.data?.graph?.nodes.length ?? 0;
  const done = (run.data?.nodeRuns ?? []).filter((n) => (TERMINAL_NODE_RUN_STATUSES as readonly string[]).includes(n.status)).length;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
  return {
    runId,
    status: run.data?.status,
    percent,
    videoArtifactId: approval.data?.attachments[0] ?? null,
    failed: run.data?.status === 'FAILED' || run.data?.status === 'CANCELLED',
  };
}
