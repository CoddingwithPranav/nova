import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ApprovalDto, BrainGraph, PerformanceOverview } from '@homelab/shared';

import { ENDPOINTS } from '@/api/endpoints';
import { loadSession } from '@/utils/secureStorage';

import { brainPoints, performanceSummary, type BrainPoints, type OrbState, type PerformanceSummary } from './draw';

/**
 * What the widgets show, fetched from the lab and kept.
 *
 * A widget update runs headless — the app may not be open, so there is no
 * store and no query cache. The session is read straight from secure storage,
 * and the last good answer is kept in AsyncStorage so a widget draws at once,
 * and offline, with how old its numbers are.
 */
export interface WidgetData {
  /** Reviews waiting on a person. */
  approvals: number;
  brain: BrainPoints | null;
  performance: PerformanceSummary | null;
  /** When the lab last answered. */
  at: string | null;
  /** The voice state the app last reported; `idle` when it is not running. */
  orb: OrbState;
  signedIn: boolean;
}

const CACHE_KEY = 'nova.widgets';
const EMPTY: WidgetData = { approvals: 0, brain: null, performance: null, at: null, orb: 'idle', signedIn: false };

export async function cachedWidgetData(): Promise<WidgetData> {
  try {
    const raw = await AsyncStorage.getItem(CACHE_KEY);
    return raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<WidgetData>) } : EMPTY;
  } catch {
    return EMPTY;
  }
}

async function remember(data: WidgetData): Promise<void> {
  await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(data)).catch(() => undefined);
}

/** The orb follows the app's voice: written by the controller, read by the widget. */
export async function setWidgetOrb(orb: OrbState): Promise<WidgetData> {
  const data = { ...(await cachedWidgetData()), orb };
  await remember(data);
  return data;
}

/**
 * Asks the lab for all three at once. Each part that fails keeps its cached
 * value — a lab that is restarting must not blank a widget.
 */
export async function fetchWidgetData(): Promise<WidgetData> {
  const cached = await cachedWidgetData();
  const session = await loadSession().catch(() => null);
  if (!session) {
    const data = { ...EMPTY, orb: cached.orb };
    await remember(data);
    return data;
  }
  const get = async <T>(path: string): Promise<T | null> => {
    try {
      const response = await fetch(`${session.server}${path}`, { headers: { Authorization: `Bearer ${session.token}` } });
      return response.ok ? ((await response.json()) as T) : null;
    } catch {
      return null;
    }
  };
  const [approvals, graph, overview] = await Promise.all([
    get<ApprovalDto[]>(ENDPOINTS.approvals.list),
    get<BrainGraph>(ENDPOINTS.nova.memoryGraph),
    get<PerformanceOverview>(`${ENDPOINTS.social.overview}?days=7`),
  ]);
  const answered = approvals !== null || graph !== null || overview !== null;
  const data: WidgetData = {
    approvals: Array.isArray(approvals) ? approvals.filter((entry) => entry.decision === 'PENDING').length : cached.approvals,
    brain: graph?.nodes ? brainPoints(graph) : cached.brain,
    performance: overview?.platforms ? performanceSummary(overview) : cached.performance,
    at: answered ? new Date().toISOString() : cached.at,
    orb: cached.orb,
    signedIn: true,
  };
  await remember(data);
  return data;
}
