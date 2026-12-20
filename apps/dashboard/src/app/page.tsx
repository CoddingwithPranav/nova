'use client';

import { useSession } from '@/lib/auth-client';
import { useNovaContext } from '@/components/nova/nova-provider';
import { NovaHome } from '@/components/nova/nova-surface';

/**
 * The overview is the phone's home screen (`apps/mobile/src/app/(tabs)/index.tsx`)
 * on the web: the orb, one question and a way to answer it. Nothing to
 * scroll. Nova's conversation, Activity and session all live on this page
 * (`NovaHome`); this file supplies only the words under the orb.
 */
export default function OverviewPage() {
  const nova = useNovaContext();
  const { data: session } = useSession();

  const first = session?.user.name?.trim().split(/\s+/)[0];
  const greeting = first ? `${greetingFor(new Date())}, ${first}` : greetingFor(new Date());
  const line = nova.state === 'idle' ? 'What shall we make today?' : nova.state === 'speaking' ? 'Answering…' : 'Working on it…';

  return (
    <NovaHome
      hero={
        // A heading and the line under it — never a label above it.
        <div className="home-rise shrink-0 px-4 pt-1 text-center">
          <h1 className="font-display text-[32px] leading-tight font-semibold tracking-[-0.025em] text-balance text-text sm:text-[42px]">
            {greeting}
          </h1>
          <p className="mt-2 flex items-center justify-center gap-2 text-[15px] text-text-dim sm:text-base">
            {nova.state === 'idle' ? null : <span className="pulse size-1.5 rounded-full bg-signal" aria-hidden />}
            {line}
          </p>
        </div>
      }
      // Empty space under the pill, where the week's numbers were (operator, 2026-10-31).
      footer={<div className="h-10 shrink-0 sm:h-14" aria-hidden />}
    />
  );
}

function greetingFor(now: Date): string {
  const hour = now.getHours();
  return hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
}


