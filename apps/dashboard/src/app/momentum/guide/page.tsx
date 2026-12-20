'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ArrowUp, CalendarRange, Trash2 } from 'lucide-react';
import { mo, type MoGuideMessage } from '@/lib/momentum-api';
import { Markdown } from '@/components/ui/markdown';
import { Segmented } from '@/components/ui/segmented';
import { useToast } from '@/components/ui/toast';
import { CompanionFigure } from '@/components/mo/avatar';
import { useToday } from '@/components/mo/use-momentum';

const THREADS = [
  { id: 'chat', label: 'Talk', hint: 'Plan your day, reflect, or think something through.', starters: ['What matters most to me today?', 'I keep missing my workout. Help?', 'What should I learn next for my remote-job goal?'] },
  { id: 'plan', label: 'Plan', hint: 'Weekly plans with easy versions for low-energy days.', starters: ['Plan my week', 'Make a 30-day TypeScript plan', 'I have one free hour — what is the best use of it?'] },
  { id: 'interview', label: 'Mock interview', hint: 'One question at a time, with feedback after each answer.', starters: ['Start a frontend interview', 'Ask me a system design question', 'Behavioural questions, please'] },
  { id: 'english', label: 'English', hint: 'A friendly conversation with one gentle tip per reply.', starters: ['Let’s talk about my weekend', 'Pretend you are a recruiter calling me', 'Help me explain my last project'] },
] as const;
type Thread = (typeof THREADS)[number]['id'];

export default function GuidePage() {
  return (
    <Suspense fallback={null}>
      <Guide />
    </Suspense>
  );
}

/**
 * Your Guide (spec §12): helps you plan and reflect rather than lecturing,
 * every suggestion optional. The same AI powers Quick Reset — there is one
 * Guide, not a second chatbot.
 */
function Guide() {
  const params = useSearchParams();
  const today = useToday();
  const toast = useToast();
  const initial = (THREADS.find((thread) => thread.id === params.get('thread'))?.id ?? 'chat') as Thread;
  const [thread, setThread] = useState<Thread>(initial);
  const messages = useQuery({ queryKey: ['mo', 'guide', thread], queryFn: () => mo.guide(thread) });
  const [pending, setPending] = useState<MoGuideMessage[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const spec = THREADS.find((entry) => entry.id === thread)!;
  const list = [...(messages.data ?? []), ...pending];

  useEffect(() => end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }), [list.length, busy]);

  const send = async (content: string) => {
    if (!content.trim() || busy) return;
    setText('');
    setBusy(true);
    setPending([{ id: 'pending', role: 'user', content, createdAt: new Date().toISOString() }]);
    try {
      await mo.sendGuide(thread, content);
      await messages.refetch();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setPending([]);
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented label="Conversation" value={thread} onChange={(value) => (setThread(value), setPending([]))} segments={THREADS.map((entry) => ({ id: entry.id, label: entry.label }))} />
        <button type="button" disabled={busy} onClick={() => (setThread('plan'), setBusy(true), void mo.weeklyPlan().then(() => messages.refetch()).finally(() => setBusy(false)))} className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-full border border-line px-3 text-xs text-text-dim hover:text-text">
          <CalendarRange size={13} /> Weekly plan
        </button>
        {list.length ? (
          <button type="button" aria-label="Clear this conversation" onClick={() => void mo.clearGuide(thread).then(() => messages.refetch())} className="flex size-9 items-center justify-center rounded-full text-text-faint hover:text-state-failed">
            <Trash2 size={14} />
          </button>
        ) : null}
      </div>

      <div className="mt-4 min-h-0 flex-1 space-y-4 overflow-y-auto pb-4">
        {list.length === 0 ? (
          <div className="flex flex-col items-center gap-4 py-10 text-center">
            {today.data ? <CompanionFigure companion={today.data.profile.companion} mood="curious" size={96} /> : null}
            <div>
              <h2 className="font-display text-[22px] font-semibold text-text">{spec.label === 'Talk' ? 'Your Guide is here.' : spec.label}</h2>
              <p className="text-[14px] text-text-dim">{spec.hint}</p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {spec.starters.map((starter) => (
                <button key={starter} type="button" onClick={() => void send(starter)} className="glass h-10 rounded-full px-4 text-[13px] text-text hover:border-signal/60">
                  {starter}
                </button>
              ))}
            </div>
            <p className="max-w-md text-[11px] text-text-faint">A personal development companion, not a therapist. For anything serious, please talk to someone you trust or a professional.</p>
          </div>
        ) : (
          list.map((message) => (
            <div key={message.id} className={clsx('flex', message.role === 'user' ? 'justify-end' : 'justify-start')}>
              <div className={clsx('max-w-[85%] rounded-[20px] px-4 py-2.5 text-[14px] leading-relaxed', message.role === 'user' ? 'bg-signal/15 text-text' : 'panel text-text-dim')}>
                {message.role === 'guide' ? <Markdown>{message.content}</Markdown> : message.content}
              </div>
            </div>
          ))
        )}
        {busy ? (
          <div className="flex justify-start">
            <div className="panel rounded-[20px] px-4 py-3 text-[13px] text-text-faint">
              <span className="pulse">Thinking…</span>
            </div>
          </div>
        ) : null}
        <div ref={end} />
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void send(text);
        }}
        className="glass sticky bottom-0 flex items-end gap-2 rounded-[22px] p-2"
      >
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void send(text);
            }
          }}
          rows={1}
          placeholder={thread === 'interview' ? 'Your answer…' : 'Write to your Guide'}
          className="field-sizing-content max-h-40 min-h-10 flex-1 resize-none bg-transparent px-3 py-2 text-[14px] text-text outline-none placeholder:text-text-faint"
        />
        <button type="submit" disabled={!text.trim() || busy} aria-label="Send" className="flex size-10 shrink-0 items-center justify-center rounded-full bg-signal text-ink disabled:opacity-40">
          <ArrowUp size={17} />
        </button>
      </form>
    </div>
  );
}
