import type {
  Avatar,
  Companion,
  DaySummary,
  JOB_APPLICATION_STATUSES,
  LevelInfo,
  MoCelebration,
  MoProfileDto,
  MoQuestDto,
  MoTodayDto,
  OnboardingInput,
  QuestLevel,
  QuestState,
  Region,
  ResetCategory,
  ResetDto,
  ResetFeeling,
  UnlockSpec,
  ConsistencyPeriod,
  EnglishActivity,
} from '@homelab/shared';
import { request } from './api';

const json = (body: unknown) => JSON.stringify(body);
const post = <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : json(body), ...(headers ? { headers: { 'Content-Type': 'application/json', ...headers } } : {}) });
const patch = <T>(path: string, body: unknown) => request<T>(path, { method: 'PATCH', body: json(body) });
const del = <T>(path: string) => request<T>(path, { method: 'DELETE' });

export interface MoCommitment {
  id: string;
  region: Region;
  name: string;
  icon: string;
  easy: string;
  normal: string;
  challenge: string;
  easyMinutes: number;
  normalMinutes: number;
  challengeMinutes: number;
  days: number[];
  slot: 'main' | 'side';
  active: boolean;
}

export interface MoMemory {
  id: string;
  date: string;
  title: string;
  note: string;
  category: string;
  people: string;
  place: string;
  artifactId: string | null;
  createdAt: string;
}

export interface MoMonth {
  id: string;
  month: string;
  title: string;
  intention: string;
  theme: string;
  bannerArtifactId: string | null;
  bannerJobId: string | null;
  reflection: string | null;
  celebratedAt: string | null;
  chapter: { title: string; focus: string; boss: string };
}

export interface MoCalendar {
  today: string;
  month: MoMonth;
  days: DaySummary[];
  notes: { date: string; journal: string | null; proudOf: string | null; mattersMost: string | null; mood: string | null }[];
  memories: MoMemory[];
  bosses: MoBoss[];
}

export interface MoBoss {
  id: string;
  month: string;
  title: string;
  description: string;
  doneAt: string | null;
  reflection: string | null;
}

export interface MoProgress {
  today: string;
  momentum: { date: string; value: number }[];
  growth: { date: string; total: number; regions: Record<string, number> }[];
  weeks: ConsistencyPeriod[];
  months: ConsistencyPeriod[];
  balance: Record<Region, number>;
  recentXp: Partial<Record<Region, number>>;
  totals: Record<Region, number>;
  level: LevelInfo;
  run: number;
  days: DaySummary[];
}

export interface MoSkillNode {
  id: string;
  tree: string;
  key: string;
  parentKey: string | null;
  name: string;
  description: string;
  status: 'locked' | 'learning' | 'done';
  level: number;
  practice: number;
  notes: string;
  project: string;
  revisionDueAt: string | null;
}

export interface MoCard {
  id: string;
  deck: string;
  front: string;
  back: string;
  example: string | null;
  interval: number;
  reps: number;
  dueAt: string;
}

export interface MoJob {
  id: string;
  company: string;
  role: string;
  url: string | null;
  location: string;
  salary: string | null;
  source: string | null;
  status: (typeof JOB_APPLICATION_STATUSES)[number]['key'];
  quality: number | null;
  appliedAt: string | null;
  followUpAt: string | null;
  notes: string;
  interviews: { date: string; stage: string; feedback: string }[];
  improvements: string[];
  position: number;
}

export interface MoCampaign {
  current: string | null;
  milestones: { key: string; title: string; blurb: string; icon: string; index: number; done: number; total: number; complete: boolean; missions: { id: string; title: string; description: string; doneAt: string | null }[] }[];
}

export interface MoGuideMessage {
  id: string;
  role: 'user' | 'guide';
  content: string;
  createdAt: string;
  ok?: boolean;
}

export interface MoDiscoveries {
  items: ResetDto[];
  byCategory: Record<ResetCategory, number>;
  minutes: number;
  topics: string[];
  tracks: { key: string; label: string; total: number; explored: string[] }[];
}

export interface MoRescuePlan {
  feeling: Exclude<ResetFeeling, 'surprise'>;
  plan: string;
  categories: ResetCategory[];
  favorite: boolean;
  custom: boolean;
}

export interface MoMonthSummary {
  month: string;
  title: string;
  intention: string;
  theme: string;
  bannerArtifactId: string | null;
  reflection: string | null;
  celebratedAt: string | null;
  xpGained: number;
  regionXp: Record<Region, number>;
  levelStart: LevelInfo;
  levelEnd: LevelInfo;
  activeDays: number;
  questsDone: number;
  restDays: number;
  meditations: { count: number; minutes: number };
  memories: { id: string; date: string; title: string; place: string; category: string; artifactId: string | null }[];
  achievements: { key: string; title: string; icon: string }[];
  bosses: { title: string; done: boolean }[];
  missionsDone: number;
  consistency: number | null;
  next: { month: string; title: string; focus: string; boss: string };
}

type WithCelebration<T> = T & { celebration: MoCelebration | null };

/** Momentum — private to the signed-in account (docs/momentum.md). */
export const mo = {
  today: () => request<MoTodayDto>('/momentum/today'),
  refresh: () => post<MoTodayDto>('/momentum/today/refresh'),
  profile: () => request<MoProfileDto>('/momentum/profile'),
  updateProfile: (body: Partial<{ identity: string; ambition: string; yearlyMission: string; missionDeadline: string | null; reminderStyle: string; joys: string[]; freeTime: string[]; focusAreas: Region[]; avatar: Partial<Avatar>; companion: Partial<Companion>; preferences: Record<string, unknown> }>) =>
    patch<MoProfileDto>('/momentum/profile', body),
  onboard: (body: OnboardingInput) => post<MoTodayDto>('/momentum/onboarding', body, { 'x-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone }),
  checkIn: (body: { easy: string; hard: string; enjoyable: string }) => post<{ reply: string; ok: boolean }>('/momentum/check-in', body),
  dismissAdapt: (commitmentId: string) => post(`/momentum/adapt/${commitmentId}/dismiss`),

  updateQuest: (id: string, body: { level?: QuestLevel; state: QuestState }) => patch<{ quest: MoQuestDto; celebration: MoCelebration }>(`/momentum/quests/${id}`, body),
  updateDay: (date: string, body: { isRest?: boolean; mattersMost?: string | null; proudOf?: string | null; journal?: string | null; mood?: string | null }) => patch(`/momentum/days/${date}`, body),
  day: (date: string) =>
    request<{ date: string; day: { isRest: boolean; mattersMost: string | null; proudOf: string | null; journal: string | null; mood: string | null } | null; quests: MoQuestDto[]; memories: MoMemory[]; meditations: { kind: string; minutes: number }[]; achievements: { key: string; title: string; icon: string }[]; xp: number }>(`/momentum/days/${date}`),
  commitments: () => request<MoCommitment[]>('/momentum/commitments'),
  createCommitment: (body: { region: Region; name: string; icon: string; easy: { text: string; minutes: number }; normal: { text: string; minutes: number }; challenge: { text: string; minutes: number }; days: number[]; slot: 'main' | 'side' }) =>
    post<MoCommitment>('/momentum/commitments', body),
  updateCommitment: (id: string, body: Record<string, unknown>) => patch<MoCommitment>(`/momentum/commitments/${id}`, body),
  deleteCommitment: (id: string) => del(`/momentum/commitments/${id}`),

  calendar: (month: string) => request<MoCalendar>(`/momentum/calendar/${month}`),
  monthSummary: (month: string) => request<MoMonthSummary>(`/momentum/months/${month}/summary`),
  updateMonth: (month: string, body: { title?: string; intention?: string; theme?: string; bannerArtifactId?: string | null; reflection?: string | null; celebrated?: boolean }) => patch<MoMonth>(`/momentum/months/${month}`, body),
  banner: (month: string, prompt: string) => post<MoMonth>(`/momentum/months/${month}/banner`, { prompt }),
  progress: (days = 90) => request<MoProgress>(`/momentum/progress?days=${days}`),
  achievements: () => request<{ achievements: { key: string; title: string; description: string; icon: string; unlockedAt: string | null }[]; unlocks: (UnlockSpec & { unlocked: boolean })[]; stats: Record<string, number> }>('/momentum/achievements'),
  character: () => request<{ avatar: Avatar; companion: Companion; unlocked: string[]; level: LevelInfo; items: UnlockSpec[] }>('/momentum/character'),
  syncUnlocks: () => post<MoCelebration>('/momentum/character/sync'),

  meditate: (kind: string, minutes: number) => post<WithCelebration<{ sessions: number }>>('/momentum/meditations', { kind, minutes }),
  meditations: () => request<{ sessions: { kind: string; minutes: number; completedAt: string }[]; total: number; totalMinutes: number; dayIndex: number }>('/momentum/meditations'),
  pause: (feelings: string[], action?: string) => post<{ message: string; achievements: { key: string; title: string }[] }>('/momentum/pause', { feelings, action }),
  shields: () => request<{ id: string; name: string; kind: string; start: string; end: string; days: number[]; steps: string[]; active: boolean }[]>('/momentum/shields'),
  createShield: (body: { name: string; kind: string; start: string; end: string; days: number[]; steps: string[] }) => post('/momentum/shields', body),
  updateShield: (id: string, body: Record<string, unknown>) => patch(`/momentum/shields/${id}`, body),
  deleteShield: (id: string) => del(`/momentum/shields/${id}`),
  answer: (key: string, answer?: string) => post<{ correct: boolean | null; already: boolean; celebration: MoCelebration | null; explanation: string | null; answer: string | null }>('/momentum/challenges', { key, answer }),
  challenges: () => request<{ key: string; date: string; correct: boolean | null }[]>('/momentum/challenges'),

  skills: () => request<MoSkillNode[]>('/momentum/skills'),
  updateSkill: (id: string, body: Partial<Pick<MoSkillNode, 'status' | 'level' | 'notes' | 'project' | 'practice'>>) => patch<WithCelebration<{ nodes: MoSkillNode[] }>>(`/momentum/skills/${id}`, body),
  resources: (skill: string) => post<{ text: string; ok: boolean }>('/momentum/skills/resources', { skill }),
  explain: (concept: string) => post<{ text: string; ok: boolean }>('/momentum/explain', { concept }),
  cards: (deck?: string) => request<{ cards: MoCard[]; due: number; decks: string[] }>(`/momentum/cards${deck ? `?deck=${deck}` : ''}`),
  createCard: (body: { deck: string; front: string; back: string; example?: string }) => post('/momentum/cards', body),
  review: (id: string, grade: number) => post<{ interval: number; dueAt: string }>(`/momentum/cards/${id}/review`, { grade }),
  deleteCard: (id: string) => del(`/momentum/cards/${id}`),
  speaking: () => request<{ id: string; kind: string; prompt: string; minutes: number; transcript: string; confidence: number | null; feedback: { text: string; ok: boolean } | null; createdAt: string }[]>('/momentum/speaking'),
  logSpeaking: (body: { kind: string; prompt: string; minutes: number; transcript: string; confidence?: number; feedback: boolean }) =>
    post<WithCelebration<{ session: { feedback: { text: string; ok: boolean } | null } }>>('/momentum/speaking', body),
  english: () => request<Record<EnglishActivity, { title: string; icon: string; prompts: readonly string[] }>>('/momentum/english'),

  memories: (from?: string, to?: string) => request<MoMemory[]>(`/momentum/memories${from && to ? `?from=${from}&to=${to}` : ''}`),
  createMemory: (body: { date: string; title: string; note?: string; category?: string; people?: string; place?: string; artifactId?: string | null }) => post<WithCelebration<{ memory: MoMemory }>>('/momentum/memories', body),
  deleteMemory: (id: string) => del(`/momentum/memories/${id}`),
  completeActivity: (key: string, minutes: number) => post<WithCelebration<object>>('/momentum/activities/complete', { key, minutes }),

  campaign: () => request<MoCampaign>('/momentum/campaign'),
  createMission: (body: { milestoneKey: string; title: string }) => post<MoCampaign>('/momentum/missions', body),
  updateMission: (id: string, body: { title?: string; done?: boolean }) => patch<WithCelebration<{ campaign: MoCampaign }>>(`/momentum/missions/${id}`, body),
  deleteMission: (id: string) => del<MoCampaign>(`/momentum/missions/${id}`),
  jobs: () => request<MoJob[]>('/momentum/jobs'),
  createJob: (body: Partial<MoJob> & { company: string; role: string }) => post<WithCelebration<{ job: MoJob }>>('/momentum/jobs', body),
  updateJob: (id: string, body: Partial<MoJob>) => patch<WithCelebration<{ job: MoJob }>>(`/momentum/jobs/${id}`, body),
  deleteJob: (id: string) => del(`/momentum/jobs/${id}`),
  bosses: () => request<MoBoss[]>('/momentum/bosses'),
  createBoss: (body: { month: string; title: string; description?: string }) => post<MoBoss>('/momentum/bosses', body),
  updateBoss: (id: string, body: { done?: boolean; reflection?: string | null; title?: string }) => patch<WithCelebration<{ bosses: MoBoss[] }>>(`/momentum/bosses/${id}`, body),
  deleteBoss: (id: string) => del(`/momentum/bosses/${id}`),

  guide: (thread: string) => request<MoGuideMessage[]>(`/momentum/guide/${thread}`),
  sendGuide: (thread: string, content: string) => post<MoGuideMessage>('/momentum/guide', { thread, content }),
  clearGuide: (thread: string) => del(`/momentum/guide/${thread}`),
  weeklyPlan: () => post<MoGuideMessage>('/momentum/guide/weekly-plan'),

  quickReset: (body: { feeling?: ResetFeeling; minutes?: 2 | 5 | 10; energy?: 'low' | 'medium' | 'high'; category?: ResetCategory; replacing?: string }) => post<ResetDto>('/momentum/reset', body),
  reset: (id: string) => request<ResetDto>(`/momentum/reset/${id}`),
  startReset: (id: string) => post<ResetDto>(`/momentum/reset/${id}/start`),
  completeReset: (id: string, body: { helpful?: 'yes' | 'little' | 'no'; minutes?: number; correct?: number }) => post<{ reset: ResetDto; celebration: MoCelebration | null }>(`/momentum/reset/${id}/complete`, body),
  discoveries: () => request<MoDiscoveries>('/momentum/reset/discoveries'),
  rescuePlans: () => request<MoRescuePlan[]>('/momentum/reset/plans'),
  saveRescuePlan: (feeling: string, body: { plan?: string; favorite?: boolean }) => patch<MoRescuePlan[]>(`/momentum/reset/plans/${feeling}`, body),
  suggestions: () => request<{ part: string; items: { category: ResetCategory; title: string; minutes: number }[] }>('/momentum/reset/suggestions'),
};
