import { IconButton } from '@/components/primitives';
import { ringsFor, useReviewPrefs, useSetReviewPrefs, withTopic } from '@/hooks/api/notifications';

/**
 * Whether this topic's reviews ring the phone, switched in one tap
 * (docs/mobile.md, Push). Only for phone reviews — nothing else rings.
 * Nothing shows until the phone has registered for push.
 */
export function TopicBell({ topic }: { topic: string | null }) {
  const prefs = useReviewPrefs();
  const save = useSetReviewPrefs();
  const current = prefs.data;
  if (!current) return null;
  const rings = ringsFor(current, topic);
  const name = topic ?? 'reviews with no topic';
  const toggle = () => {
    if (topic === null) save.mutate({ ...current, reviewsEnabled: true, reviewUncategorised: !rings });
    else save.mutate(withTopic({ ...current, reviewsEnabled: rings ? current.reviewsEnabled : true }, topic, !rings));
  };
  return (
    <IconButton
      icon={rings ? 'notifications' : 'notifications-off-outline'}
      label={rings ? `Stop notifying for ${name}` : `Notify me for ${name}`}
      tone={rings ? 'signal' : 'plain'}
      size={32}
      onPress={toggle}
    />
  );
}
