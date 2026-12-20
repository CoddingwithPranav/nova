import { micLabel, type VoiceStatus } from '@homelab/shared';

export function greetingFor(now: Date): string {
  const hour = now.getHours();
  return hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
}

/**
 * The two lines under the orb on the home screen: who she is greeting, and
 * either the question or what voice is doing right now. Voice states come
 * through `micLabel`'s rule — never "listening" when nothing is.
 */
export function homeWords({ voiceOn, status, name, now }: { voiceOn: boolean; status: VoiceStatus; name: string | undefined; now: Date }): {
  subtitle: string;
  heading: string;
} {
  const first = name?.trim().split(/\s+/)[0];
  const greeting = first ? `${greetingFor(now)}, ${first}` : greetingFor(now);
  if (!voiceOn) return { subtitle: greeting, heading: 'How can I help\nyou today?' };
  const heading: Record<VoiceStatus, string> = {
    listening: 'I’m listening.',
    thinking: 'Thinking it through…',
    speaking: 'Speaking…',
    connecting: 'Connecting…',
    offline: 'Voice is offline.',
    idle: 'Voice is on.',
  };
  return { subtitle: `${greeting} · ${micLabel(true, status)}`, heading: heading[status] };
}
