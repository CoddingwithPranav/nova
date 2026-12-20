'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CARD_TYPES, CARD_TYPE_IDS, SEVERITIES, formatMinutes } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { Bars } from '@/components/charts/bars';
import { Donut } from '@/components/charts/donut';
import { Segmented } from '@/components/ui/segmented';
import { Skeleton } from '@/components/ui/skeleton';
import { tone } from '@/components/glyph';
import { CardLine } from '@/components/wb/atoms';
import { todayKey, useCardParam, useWorkboard } from '@/components/wb/use-workboard';

const SEVERITY_CLASS: Record<string, string> = { minor: 'text-state-queued', major: 'text-state-cancelled', critical: 'text-state-failed', blocker: 'text-category-generation', unset: 'text-text-faint' };

/** How the work is going: done versus pending, delivery over time, bugs, features, overdue and time spent. */
export default function ReportsPage() {
  const lab = useWorkboard();
  const [, setCard] = useCardParam();
  const [projectId, setProjectId] = useState('');
  const [days, setDays] = useState<'14' | '30' | '90'>('30');
  const report = useQuery({ queryKey: ['wb', 'report', projectId, days], queryFn: () => wb.reports(projectId || undefined, Number(days)) });
  const review = useQuery({ queryKey: ['wb', 'weekly-review', projectId], queryFn: () => wb.weeklyReview(projectId || undefined) });
  const data = report.data;
  const today = todayKey();
  const label = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select value={projectId} onChange={(event) => setProjectId(event.target.value)} className="h-9 rounded-full border border-line bg-panel px-3 text-[13px] text-text">
          <option value="">All projects</option>
          {[...lab.projects.values()].map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <Segmented label="Range" className="ml-auto" value={days} onChange={setDays} segments={[{ id: '14', label: '14 days' }, { id: '30', label: '30 days' }, { id: '90', label: '90 days' }]} />
      </div>

      {!data ? (
        <div className="grid gap-4 md:grid-cols-2">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-56 rounded-[20px]" />
          ))}
        </div>
      ) : (
        <>
          <div className="tabular grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Figure label="Completed" value={data.completed} token="state-completed" />
            <Figure label="Pending" value={data.pending} token="state-running" />
            <Figure label="Overdue" value={data.overdue} token={data.overdue ? 'state-failed' : 'text-faint'} />
            <Figure label="Time logged" value={formatMinutes(data.timeSpentMinutes)} token="signal" />
          </div>

          <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <Panel title="Work completed over time" note={`${data.doneOverTime.reduce((sum, point) => sum + point.done, 0)} done · ${data.doneOverTime.reduce((sum, point) => sum + point.created, 0)} created`}>
              <Bars values={data.doneOverTime.map((point) => point.done)} labels={data.doneOverTime.map((point) => label(point.date))} tone="text-state-completed" height={150} unit=" done" />
              <div className="mt-3 text-[11px] text-text-faint">Created per day</div>
              <Bars values={data.doneOverTime.map((point) => point.created)} labels={data.doneOverTime.map((point) => label(point.date))} tone="text-signal" height={60} unit=" created" />
            </Panel>
            <Panel title="Completed versus pending">
              <Donut
                centre={String(data.completed + data.pending)}
                caption="cards"
                segments={[
                  { label: 'Completed', value: data.completed, tone: 'text-state-completed' },
                  { label: 'Pending', value: data.pending, tone: 'text-state-running' },
                  { label: 'Cancelled', value: data.cancelled, tone: 'text-state-cancelled' },
                ]}
              />
            </Panel>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <Panel title="Open bugs by severity" note={`${data.bugsResolved} resolved`}>
              <Donut
                centre={String(Object.values(data.openBugsBySeverity).reduce((sum, value) => sum + value, 0))}
                caption="open bugs"
                segments={[...SEVERITIES, 'unset' as const].map((severity) => ({ label: severity[0]!.toUpperCase() + severity.slice(1), value: data.openBugsBySeverity[severity], tone: SEVERITY_CLASS[severity]! }))}
              />
            </Panel>
            <Panel title="Feature delivery">
              <div className="tabular text-[34px] font-semibold text-text">
                {data.features.done}
                <span className="text-[17px] text-text-faint"> / {data.features.total}</span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-line">
                <div className="h-full rounded-full" style={{ width: `${data.features.total ? (data.features.done / data.features.total) * 100 : 0}%`, background: tone('category-ai') }} />
              </div>
              <div className="mt-4 space-y-1.5">
                {CARD_TYPE_IDS.map((type) => (
                  <div key={type} className="flex items-center gap-2 text-xs">
                    <span className="w-16 text-text-dim">{CARD_TYPES[type].label}</span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-line">
                      <div className="h-full rounded-full" style={{ width: `${(data.byType[type] / Math.max(1, ...Object.values(data.byType))) * 100}%`, background: tone(CARD_TYPES[type].tone) }} />
                    </div>
                    <span className="tabular w-6 text-right text-text-faint">{data.byType[type]}</span>
                  </div>
                ))}
              </div>
            </Panel>
            <Panel title="Project progress">
              <div className="space-y-2.5">
                {data.byProject.map((entry) => {
                  const project = lab.projects.get(entry.projectId);
                  const percent = entry.total ? Math.round((entry.done / entry.total) * 100) : 0;
                  return (
                    <div key={entry.projectId}>
                      <div className="flex justify-between text-xs">
                        <span className="text-text">{project?.name ?? 'Project'}</span>
                        <span className="tabular text-text-faint">{percent}%</span>
                      </div>
                      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-line">
                        <div className="h-full rounded-full" style={{ width: `${percent}%`, background: tone(project?.color ?? 'signal') }} />
                      </div>
                    </div>
                  );
                })}
                {data.byProject.length === 0 ? <p className="text-xs text-text-faint">No project cards yet.</p> : null}
              </div>
            </Panel>
          </div>

          <Panel title="Time spent" note={formatMinutes(data.timeSpentMinutes)}>
            <Bars values={data.timeByDay.map((point) => point.minutes)} labels={data.timeByDay.map((point) => label(point.date))} tone="text-signal" height={90} unit=" min" />
          </Panel>

          {review.data ? (
            <Panel title="Weekly review" note={`${review.data.from} → ${review.data.to}`}>
              <p className="text-[14px] text-text">{review.data.headline}</p>
              <div className="mt-3 grid gap-4 md:grid-cols-3">
                {[
                  { title: 'Completed', cards: review.data.completed },
                  { title: 'Unfinished', cards: review.data.unfinished },
                  { title: 'Priorities for next week', cards: review.data.nextPriorities },
                ].map((group) => (
                  <div key={group.title}>
                    <div className="mb-1 px-2 text-[11px] font-medium text-text-faint">
                      {group.title} · {group.cards.length}
                    </div>
                    {group.cards.slice(0, 8).map((card) => {
                      const status = card.statusId ? lab.statuses.get(card.statusId) : undefined;
                      return <CardLine key={card.id} card={card} today={today} statusColor={status?.color} category={status?.category} onOpen={() => setCard(card.key ?? card.id)} />;
                    })}
                    {group.cards.length === 0 ? <p className="px-2 text-xs text-text-faint">None</p> : null}
                  </div>
                ))}
              </div>
            </Panel>
          ) : null}
        </>
      )}
    </div>
  );
}

function Figure({ label, value, token }: { label: string; value: number | string; token: string }) {
  return (
    <div className="panel rounded-[20px] px-4 py-3">
      <div className="text-[11px] font-medium text-text-faint">{label}</div>
      <div className="mt-1 text-[26px] font-semibold" style={{ color: tone(token) }}>
        {value}
      </div>
    </div>
  );
}

function Panel({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="panel rounded-[20px] p-4">
      <div className="mb-3 flex items-baseline gap-2">
        <h2 className="text-[14px] font-semibold text-text">{title}</h2>
        {note ? <span className="tabular ml-auto text-[11px] text-text-faint">{note}</span> : null}
      </div>
      {children}
    </section>
  );
}
