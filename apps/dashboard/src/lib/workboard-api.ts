import type {
  BulkCardsInput,
  CardFilter,
  CreateCardInput,
  RelationKind,
  UpdateCardInput,
  WbActivityDto,
  WbBootstrapDto,
  WbCardDetailDto,
  WbCardDto,
  WbNotificationDto,
  WbOverviewDto,
  WbReport,
  WbTone,
  WeeklyReview,
  StatusCategory,
  CardType,
} from '@homelab/shared';
import { request } from './api';

const json = (body: unknown) => JSON.stringify(body);
const post = <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body: body === undefined ? undefined : json(body) });
const patch = <T>(path: string, body: unknown) => request<T>(path, { method: 'PATCH', body: json(body) });
const del = <T>(path: string) => request<T>(path, { method: 'DELETE' });

export interface WbTimeline {
  cards: WbCardDto[];
  milestones: { id: string; projectId: string; name: string; startDate: string | null; dueDate: string | null; doneAt: string | null }[];
  dependencies: { id: string; fromId: string; toId: string }[];
}

/** Workboard — the lab's shared project board (docs/workboard.md). */
export const wb = {
  bootstrap: () => request<WbBootstrapDto>('/workboard/bootstrap'),
  overview: () => request<WbOverviewDto>('/workboard/overview'),
  activity: (projectId?: string, limit = 50) => request<WbActivityDto[]>(`/workboard/activity?limit=${limit}${projectId ? `&projectId=${projectId}` : ''}`),
  search: (q: string) => request<{ cards: WbCardDto[]; projects: { id: string; key: string; name: string; icon: string; color: string; archivedAt: string | null }[] }>(`/workboard/search?q=${encodeURIComponent(q)}`),
  weeklyReview: (projectId?: string) => request<WeeklyReview>(`/workboard/weekly-review${projectId ? `?projectId=${projectId}` : ''}`),
  reports: (projectId: string | undefined, days: number) => request<WbReport>(`/workboard/reports?days=${days}${projectId ? `&projectId=${projectId}` : ''}`),
  timeline: (projectId?: string) => request<WbTimeline>(`/workboard/timeline${projectId ? `?projectId=${projectId}` : ''}`),
  archived: () => request<{ cards: WbCardDto[]; projects: WbBootstrapDto['workspaces'][number]['projects']; workspaces: { id: string; name: string; icon: string; color: string; archivedAt: string | null }[] }>('/workboard/archived'),

  createWorkspace: (body: { name: string; icon?: string; color?: WbTone }) => post<{ id: string }>('/workboard/workspaces', body),
  updateWorkspace: (id: string, body: { name?: string; icon?: string; color?: WbTone; archived?: boolean }) => patch(`/workboard/workspaces/${id}`, body),
  deleteWorkspace: (id: string) => del(`/workboard/workspaces/${id}`),

  createProject: (body: { workspaceId: string; name: string; key?: string; description?: string; color?: WbTone; icon?: string }) => post<{ id: string; key: string }>('/workboard/projects', body),
  updateProject: (id: string, body: { name?: string; description?: string | null; color?: WbTone; icon?: string; leadId?: string | null; workspaceId?: string; archived?: boolean; memberIds?: string[] }) =>
    patch(`/workboard/projects/${id}`, body),
  deleteProject: (id: string) => del(`/workboard/projects/${id}`),
  createStatus: (projectId: string, body: { name: string; color: WbTone; category: StatusCategory }) => post(`/workboard/projects/${projectId}/statuses`, body),
  updateStatus: (id: string, body: { name?: string; color?: WbTone; category?: StatusCategory; position?: number }) => patch(`/workboard/statuses/${id}`, body),
  deleteStatus: (id: string, moveTo: string) => post(`/workboard/statuses/${id}/delete`, { moveTo }),
  createLabel: (projectId: string, body: { name: string; color: WbTone }) => post(`/workboard/projects/${projectId}/labels`, body),
  deleteLabel: (id: string) => del(`/workboard/labels/${id}`),
  createMilestone: (projectId: string, body: { name: string; description?: string; startDate?: string | null; dueDate?: string | null }) => post(`/workboard/projects/${projectId}/milestones`, body),
  updateMilestone: (id: string, body: { name?: string; startDate?: string | null; dueDate?: string | null; done?: boolean; celebrated?: boolean }) => patch(`/workboard/milestones/${id}`, body),
  deleteMilestone: (id: string) => del(`/workboard/milestones/${id}`),

  cards: (query: { projectId?: string; inbox?: boolean; archived?: boolean; from?: string; to?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.projectId) params.set('projectId', query.projectId);
    if (query.inbox) params.set('inbox', 'true');
    if (query.archived) params.set('archived', 'true');
    if (query.from) params.set('from', query.from);
    if (query.to) params.set('to', query.to);
    return request<WbCardDto[]>(`/workboard/cards?${params}`);
  },
  myWork: () => request<WbCardDto[]>('/workboard/my-work'),
  card: (idOrKey: string) => request<WbCardDetailDto>(`/workboard/cards/${encodeURIComponent(idOrKey)}`),
  createCard: (body: CreateCardInput) => post<WbCardDto>('/workboard/cards', body),
  updateCard: (id: string, body: UpdateCardInput) => patch<WbCardDto>(`/workboard/cards/${id}`, body),
  moveCard: (id: string, statusId: string, position: number) => patch<WbCardDto>(`/workboard/cards/${id}/move`, { statusId, position }),
  bulk: (body: BulkCardsInput) => post<{ updated: number }>('/workboard/cards/bulk', body),
  convert: (id: string, to: 'FEATURE' | 'TASK', projectId?: string) => post<WbCardDto>(`/workboard/cards/${id}/convert`, { to, projectId }),
  deleteCard: (id: string) => del(`/workboard/cards/${id}`),
  addChecklist: (cardId: string, text: string) => post(`/workboard/cards/${cardId}/checklist`, { text }),
  updateChecklist: (id: string, body: { text?: string; done?: boolean }) => patch(`/workboard/checklist/${id}`, body),
  deleteChecklist: (id: string) => del(`/workboard/checklist/${id}`),
  addComment: (cardId: string, body: string) => post(`/workboard/cards/${cardId}/comments`, { body }),
  updateComment: (id: string, body: string) => patch(`/workboard/comments/${id}`, { body }),
  deleteComment: (id: string) => del(`/workboard/comments/${id}`),
  addAttachment: (cardId: string, artifactId: string) => post(`/workboard/cards/${cardId}/attachments`, { artifactId }),
  deleteAttachment: (id: string) => del(`/workboard/attachments/${id}`),
  addRelation: (cardId: string, toId: string, kind: RelationKind) => post(`/workboard/cards/${cardId}/relations`, { toId, kind }),
  deleteRelation: (id: string) => del(`/workboard/relations/${id}`),
  addTime: (cardId: string, minutes: number, note?: string) => post(`/workboard/cards/${cardId}/time`, { minutes, note }),
  deleteTime: (id: string) => del(`/workboard/time/${id}`),

  createTemplate: (body: { projectId?: string | null; type: CardType; name: string; title?: string; description?: string; fields?: Record<string, unknown>; checklist?: string[] }) => post('/workboard/templates', body),
  deleteTemplate: (id: string) => del(`/workboard/templates/${id}`),
  createView: (body: { projectId?: string | null; name: string; view: 'board' | 'list' | 'calendar' | 'timeline'; filters: CardFilter }) => post('/workboard/views', body),
  deleteView: (id: string) => del(`/workboard/views/${id}`),
  toggleFavorite: (kind: 'project' | 'card' | 'view', refId: string) => post<{ favorite: boolean }>('/workboard/favorites', { kind, refId }),
  focus: () => request<WbCardDto[]>('/workboard/focus'),
  addFocus: (cardId: string) => post<WbCardDto[]>('/workboard/focus', { cardId }),
  removeFocus: (cardId: string) => del<WbCardDto[]>(`/workboard/focus/${cardId}`),
  notifications: () => request<WbNotificationDto[]>('/workboard/notifications'),
  markRead: (ids?: string[]) => post('/workboard/notifications/read', { ids }),
};
