'use client';

import { useState } from 'react';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { Lock, Plus, Star, Trash2 } from 'lucide-react';
import {
  AVATAR_EYES,
  AVATAR_HAIR_COLOURS,
  AVATAR_HAIR_STYLES,
  AVATAR_SKIN,
  COMMITMENT_IDEAS,
  COMPANION_SPECIES,
  REGIONS,
  REGION_IDS,
  WB_TONES,
  type Avatar,
  type Companion,
  type Region,
} from '@homelab/shared';
import { mo, type MoCommitment } from '@/lib/momentum-api';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { AvatarFigure, CompanionFigure } from '@/components/mo/avatar';
import { useMoRefresh, useToday } from '@/components/mo/use-momentum';

const DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const FEELING_LABEL: Record<string, string> = { bored: 'When bored', restless: 'When restless', lonely: 'When lonely', stressed: 'When stressed', avoiding: 'When avoiding work', tired: 'When tired' };

/** Who you are in Momentum: your character, your companion, your commitments and your plans. */
export default function CharacterPage() {
  return (
    <div className="space-y-6">
      <Look />
      <Commitments />
      <div className="grid gap-5 lg:grid-cols-2">
        <Profile />
        <RescuePlans />
      </div>
    </div>
  );
}

function Look() {
  const refresh = useMoRefresh();
  const toast = useToast();
  const query = useQuery({ queryKey: ['mo', 'character'], queryFn: mo.character });
  const data = query.data;
  if (!data) return <Skeleton className="h-96 rounded-[24px]" />;
  const unlocked = new Set(data.unlocked);
  const owned = (kind: string) => data.items.filter((item) => item.kind === kind);
  const setAvatar = (patch: Partial<Avatar>) => void mo.updateProfile({ avatar: patch }).then(() => (query.refetch(), refresh()), (error: Error) => toast.error(error.message));
  const setCompanion = (patch: Partial<Companion>) => void mo.updateProfile({ companion: patch }).then(() => (query.refetch(), refresh()), (error: Error) => toast.error(error.message));
  const item = (kind: string, value: string | null, current: string | null, onPick: (key: string | null) => void, allowNone = false) => (
    <div className="flex flex-wrap gap-1.5">
      {allowNone ? (
        <button type="button" aria-pressed={current === null} onClick={() => onPick(null)} className={clsx('h-8 rounded-full px-3 text-xs', current === null ? 'bg-text font-semibold text-ink' : 'border border-line text-text-dim')}>
          None
        </button>
      ) : null}
      {owned(kind).map((entry) => {
        const have = unlocked.has(entry.key);
        return (
          <button
            key={entry.key}
            type="button"
            disabled={!have}
            aria-pressed={current === entry.key}
            onClick={() => onPick(entry.key)}
            title={have ? entry.name : entry.level ? `Unlocks at level ${entry.level}` : 'Unlocked by an achievement'}
            className={clsx('inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs', current === entry.key ? 'bg-text font-semibold text-ink' : have ? 'border border-line text-text-dim hover:text-text' : 'border border-dashed border-line text-text-faint')}
          >
            {have ? null : <Lock size={10} />}
            {entry.name}
            {!have && entry.level ? <span className="text-[10px]">L{entry.level}</span> : null}
          </button>
        );
      })}
      {value === null ? null : null}
    </div>
  );
  return (
    <section className="panel rounded-[24px] p-5">
      <div className="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)]">
        <div className="flex flex-col items-center gap-4">
          <AvatarFigure avatar={data.avatar} size={200} level={data.level.level} />
          <div className="text-center">
            <div className="font-display text-[19px] font-semibold text-text">{data.level.title}</div>
            <div className="tabular text-[12px] text-text-faint">{data.level.xp} XP</div>
          </div>
          <div className="flex items-end gap-2">
            <CompanionFigure companion={data.companion} mood="happy" size={90} />
            <input defaultValue={data.companion.name} onBlur={(event) => event.target.value.trim() && event.target.value !== data.companion.name && setCompanion({ name: event.target.value.trim() })} aria-label="Companion name" className="input mb-4 h-8 w-28 text-center" />
          </div>
        </div>
        <div className="space-y-4">
          <Row label="Skin">
            <div className="flex gap-1.5">
              {AVATAR_SKIN.map((colour, index) => (
                <button key={colour} type="button" aria-label={`Skin ${index + 1}`} aria-pressed={data.avatar.skin === index} onClick={() => setAvatar({ skin: index })} className="size-8 rounded-full ring-offset-2 ring-offset-[var(--color-panel)] aria-pressed:ring-2 aria-pressed:ring-text" style={{ background: colour }} />
              ))}
            </div>
          </Row>
          <Row label="Hair">
            <div className="flex flex-wrap gap-1.5">
              {AVATAR_HAIR_STYLES.map((style) => (
                <button key={style} type="button" aria-pressed={data.avatar.hair === style} onClick={() => setAvatar({ hair: style })} className={clsx('h-8 rounded-full px-3 text-xs capitalize', data.avatar.hair === style ? 'bg-text font-semibold text-ink' : 'border border-line text-text-dim')}>
                  {style}
                </button>
              ))}
            </div>
            <div className="mt-2 flex gap-1.5">
              {AVATAR_HAIR_COLOURS.map((colour, index) => (
                <button key={colour} type="button" aria-label={`Hair colour ${index + 1}`} aria-pressed={data.avatar.hairColour === index} onClick={() => setAvatar({ hairColour: index })} className="size-7 rounded-full ring-offset-2 ring-offset-[var(--color-panel)] aria-pressed:ring-2 aria-pressed:ring-text" style={{ background: colour }} />
              ))}
            </div>
          </Row>
          <Row label="Eyes">
            <div className="flex gap-1.5">
              {AVATAR_EYES.map((eyes) => (
                <button key={eyes} type="button" aria-pressed={data.avatar.eyes === eyes} onClick={() => setAvatar({ eyes })} className={clsx('h-8 rounded-full px-3 text-xs capitalize', data.avatar.eyes === eyes ? 'bg-text font-semibold text-ink' : 'border border-line text-text-dim')}>
                  {eyes}
                </button>
              ))}
            </div>
          </Row>
          <Row label="Clothing">
            {item('outfit', null, data.avatar.outfit, (key) => key && setAvatar({ outfit: key }))}
            <div className="mt-2 flex flex-wrap gap-1.5">
              {WB_TONES.slice(0, 10).map((option) => (
                <button key={option} type="button" aria-label={option} aria-pressed={data.avatar.outfitTone === option} onClick={() => setAvatar({ outfitTone: option })} className="size-6 rounded-full ring-offset-2 ring-offset-[var(--color-panel)] aria-pressed:ring-2 aria-pressed:ring-text" style={{ background: tone(option) }} />
              ))}
            </div>
          </Row>
          <Row label="Accessory">{item('accessory', null, data.avatar.accessory, (key) => setAvatar({ accessory: key }), true)}</Row>
          <Row label="Background">{item('background', null, data.avatar.background, (key) => key && setAvatar({ background: key }))}</Row>
          <Row label="Companion">
            <div className="flex flex-wrap gap-1.5">
              {COMPANION_SPECIES.map((species) => {
                const have = unlocked.has(`pet-${species}`);
                return (
                  <button key={species} type="button" disabled={!have} aria-pressed={data.companion.species === species} onClick={() => setCompanion({ species })} className={clsx('inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs capitalize', data.companion.species === species ? 'bg-text font-semibold text-ink' : have ? 'border border-line text-text-dim' : 'border border-dashed border-line text-text-faint')}>
                    {have ? null : <Lock size={10} />}
                    {species}
                  </button>
                );
              })}
            </div>
            <div className="mt-2">{item('companionAccessory', null, data.companion.accessory, (key) => setCompanion({ accessory: key }), true)}</div>
          </Row>
          <p className="text-[11px] text-text-faint">Rewards come from effort and are never taken away. Missing a day costs you nothing you have earned.</p>
        </div>
      </div>
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-2 sm:grid-cols-[96px_minmax(0,1fr)]">
      <span className="pt-1.5 text-[12px] font-medium text-text-faint">{label}</span>
      <div>{children}</div>
    </div>
  );
}

function Commitments() {
  const refresh = useMoRefresh();
  const toast = useToast();
  const query = useQuery({ queryKey: ['mo', 'commitments'], queryFn: mo.commitments });
  const [editing, setEditing] = useState<string | null>(null);
  const list = query.data ?? [];
  const act = (promise: Promise<unknown>) => promise.then(() => (query.refetch(), refresh()), (error: Error) => toast.error(error.message));
  const ideas = COMMITMENT_IDEAS.filter((idea) => !list.some((entry) => entry.name === idea.name));
  return (
    <section id="commitments" className="panel scroll-mt-20 rounded-[24px] p-5">
      <h2 className="font-display text-[20px] font-semibold text-text">Your commitments</h2>
      <p className="text-[13px] text-text-dim">The habits your daily quests are made from. Start small — add more only when these feel easy.</p>
      <ul className="mt-4 space-y-2">
        {list.map((commitment) => (
          <li key={commitment.id} className={clsx('rounded-2xl border px-4 py-3', commitment.active ? 'border-line-bright/50' : 'border-line opacity-55')}>
            <div className="flex flex-wrap items-center gap-3">
              <Glyph name={commitment.icon} size={18} style={{ color: tone(REGIONS[commitment.region].tone) }} />
              <span className="min-w-0 flex-1">
                <span className="block text-[14px] font-semibold text-text">
                  {commitment.name} {commitment.slot === 'main' ? <span className="ml-1 rounded-full bg-signal/15 px-2 py-0.5 text-[10px] font-semibold text-signal">Main</span> : null}
                </span>
                <span className="block text-[12px] text-text-dim">
                  {commitment.normal} · {commitment.normalMinutes} min
                </span>
              </span>
              <span className="flex gap-0.5">
                {DAYS.map((day, index) => (
                  <button
                    key={index}
                    type="button"
                    onClick={() => void act(mo.updateCommitment(commitment.id, { days: commitment.days.includes(index) ? commitment.days.filter((entry) => entry !== index) : [...commitment.days, index].sort() }))}
                    className={clsx('size-6 rounded-full text-[10px] font-semibold', commitment.days.includes(index) ? 'bg-signal/25 text-text' : 'text-text-faint hover:text-text-dim')}
                  >
                    {day}
                  </button>
                ))}
              </span>
              <button type="button" onClick={() => setEditing(editing === commitment.id ? null : commitment.id)} className="text-xs text-text-dim hover:text-signal">
                {editing === commitment.id ? 'Close' : 'Edit'}
              </button>
            </div>
            {editing === commitment.id ? <CommitmentEditor commitment={commitment} onSave={(body) => void act(mo.updateCommitment(commitment.id, body)).then(() => setEditing(null))} onDelete={() => void act(mo.deleteCommitment(commitment.id))} /> : null}
          </li>
        ))}
      </ul>
      {ideas.length ? (
        <div className="mt-4">
          <div className="mb-2 text-[12px] font-medium text-text-faint">Add one</div>
          <div className="flex flex-wrap gap-1.5">
            {ideas.map((idea) => (
              <button
                key={idea.name}
                type="button"
                onClick={() => void act(mo.createCommitment({ region: idea.region, name: idea.name, icon: idea.icon, easy: idea.easy, normal: idea.normal, challenge: idea.challenge, days: idea.days, slot: 'side' }))}
                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line px-3 text-xs text-text-dim hover:border-signal/60 hover:text-text"
              >
                <Plus size={12} /> <Glyph name={idea.icon} size={12} /> {idea.name}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function CommitmentEditor({ commitment, onSave, onDelete }: { commitment: MoCommitment; onSave: (body: Record<string, unknown>) => void; onDelete: () => void }) {
  const [form, setForm] = useState({
    name: commitment.name,
    region: commitment.region,
    slot: commitment.slot,
    active: commitment.active,
    easy: { text: commitment.easy, minutes: commitment.easyMinutes },
    normal: { text: commitment.normal, minutes: commitment.normalMinutes },
    challenge: { text: commitment.challenge, minutes: commitment.challengeMinutes },
  });
  const level = (key: 'easy' | 'normal' | 'challenge', label: string) => (
    <div className="grid grid-cols-[72px_minmax(0,1fr)_72px] items-center gap-2">
      <span className="text-[12px] text-text-faint">{label}</span>
      <input value={form[key].text} onChange={(event) => setForm({ ...form, [key]: { ...form[key], text: event.target.value } })} className="input" />
      <input type="number" min={0} max={600} value={form[key].minutes} onChange={(event) => setForm({ ...form, [key]: { ...form[key], minutes: Number(event.target.value) } })} aria-label={`${label} minutes`} className="input tabular" />
    </div>
  );
  return (
    <div className="mt-3 space-y-2 border-t border-line pt-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} className="input" />
        <select value={form.region} onChange={(event) => setForm({ ...form, region: event.target.value as Region })} className="input">
          {REGION_IDS.map((region) => (
            <option key={region} value={region}>
              {REGIONS[region].name}
            </option>
          ))}
        </select>
        <select value={form.slot} onChange={(event) => setForm({ ...form, slot: event.target.value as 'main' | 'side' })} className="input">
          <option value="side">Side quest</option>
          <option value="main">Main quest</option>
        </select>
      </div>
      {level('easy', 'Easy')}
      {level('normal', 'Normal')}
      {level('challenge', 'Challenge')}
      <div className="flex items-center gap-3 pt-1">
        <label className="flex items-center gap-1.5 text-xs text-text-dim">
          <input type="checkbox" checked={form.active} onChange={(event) => setForm({ ...form, active: event.target.checked })} className="accent-[var(--color-signal)]" /> Active
        </label>
        <button type="button" onClick={onDelete} className="inline-flex items-center gap-1 text-xs text-text-faint hover:text-state-failed">
          <Trash2 size={12} /> Remove
        </button>
        <button type="button" onClick={() => onSave(form)} className="ml-auto h-8 rounded-full bg-signal px-4 text-xs font-semibold text-ink">
          Save
        </button>
      </div>
    </div>
  );
}

function Profile() {
  const today = useToday();
  const refresh = useMoRefresh();
  const toast = useToast();
  const profile = today.data?.profile;
  if (!profile) return <Skeleton className="h-64 rounded-[24px]" />;
  const save = (body: Parameters<typeof mo.updateProfile>[0]) => void mo.updateProfile(body).then(() => (refresh(), toast.success('Saved')), (error: Error) => toast.error(error.message));
  return (
    <section className="panel space-y-3 rounded-[24px] p-5">
      <h2 className="font-display text-[18px] font-semibold text-text">Your direction</h2>
      <label className="block space-y-1">
        <span className="text-[11px] font-medium text-text-faint">Yearly mission</span>
        <textarea defaultValue={profile.yearlyMission} onBlur={(event) => event.target.value !== profile.yearlyMission && save({ yearlyMission: event.target.value })} className="input min-h-16 py-2" />
      </label>
      <label className="block space-y-1">
        <span className="text-[11px] font-medium text-text-faint">Mission date</span>
        <input type="date" defaultValue={profile.missionDeadline?.slice(0, 10) ?? ''} onBlur={(event) => save({ missionDeadline: event.target.value || null })} className="input" />
      </label>
      <label className="block space-y-1">
        <span className="text-[11px] font-medium text-text-faint">Who you are becoming</span>
        <textarea defaultValue={profile.identity} onBlur={(event) => event.target.value !== profile.identity && save({ identity: event.target.value })} className="input min-h-16 py-2" />
      </label>
      <label className="block space-y-1">
        <span className="text-[11px] font-medium text-text-faint">Reminders</span>
        <select defaultValue={profile.reminderStyle} onChange={(event) => save({ reminderStyle: event.target.value })} className="input">
          <option value="none">No reminders</option>
          <option value="gentle">One gentle nudge a day</option>
          <option value="morning-evening">Morning and evening</option>
        </select>
      </label>
    </section>
  );
}

function RescuePlans() {
  const toast = useToast();
  const query = useQuery({ queryKey: ['mo', 'rescue-plans'], queryFn: mo.rescuePlans });
  return (
    <section className="panel rounded-[24px] p-5">
      <h2 className="font-display text-[18px] font-semibold text-text">Rescue plans</h2>
      <p className="text-[12px] text-text-faint">Your first move for each kind of moment. Quick Reset follows them; star the ones you reach for most.</p>
      <ul className="mt-3 space-y-2">
        {(query.data ?? []).map((plan) => (
          <li key={plan.feeling} className="flex items-start gap-2 rounded-2xl bg-panel-raised/40 px-3 py-2">
            <button type="button" aria-label={plan.favorite ? 'Unfavourite' : 'Favourite'} onClick={() => void mo.saveRescuePlan(plan.feeling, { favorite: !plan.favorite }).then(() => query.refetch())} className="mt-1">
              <Star size={14} fill={plan.favorite ? tone('state-cancelled') : 'none'} style={{ color: plan.favorite ? tone('state-cancelled') : 'var(--color-text-faint)' }} />
            </button>
            <div className="min-w-0 flex-1">
              <div className="text-[12px] font-semibold text-text">{FEELING_LABEL[plan.feeling]}</div>
              <input
                defaultValue={plan.plan}
                onBlur={(event) => event.target.value.trim() && event.target.value !== plan.plan && void mo.saveRescuePlan(plan.feeling, { plan: event.target.value.trim() }).then(() => (query.refetch(), toast.success('Plan saved')))}
                className="mt-0.5 w-full bg-transparent text-[13px] text-text-dim outline-none focus:text-text"
              />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
