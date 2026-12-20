import { useFocusEffect } from 'expo-router';
import { useCallback } from 'react';
import { Linking, View } from 'react-native';

import { Button, Card, Text, Toggle } from '@/components/primitives';
import { ringsFor, useReviewPrefs, useReviewTopics, useSetReviewPrefs, withTopic } from '@/hooks/api/notifications';
import { registerForPush, usePushStore, type PushProblem } from '@/lib/push';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

const PROBLEM: Record<PushProblem, string> = {
  'not-configured': 'This build has no push project, so the lab cannot reach it. The setup is once, in docs/mobile.md (Push).',
  denied: 'Notifications are off for this app in Android settings.',
  failed: 'This phone could not register with the lab. Check the connection and try again.',
};

/**
 * What rings this phone (docs/mobile.md, Push), chosen per phone — not per
 * user, so two phones signed in to one account choose separately.
 *
 * - **Account alerts** (an account signed out, flagged, or needing you):
 *   opt-in, off until this phone turns them on.
 * - **Reviews**: opt-in per topic; a topic appears here as soon as the lab
 *   knows it, switched off until ticked.
 */
export function ReviewNotifications() {
  const theme = useTheme();
  const token = usePushStore((s) => s.token);
  const problem = usePushStore((s) => s.problem);
  const topics = useReviewTopics();
  const prefs = useReviewPrefs();
  const save = useSetReviewPrefs();
  const { refetch: refetchTopics } = topics;
  const { refetch: refetchPrefs } = prefs;

  // A tab stays mounted, so a topic added on the Ideas page while the app
  // runs would never appear: re-read both each time Settings is opened.
  useFocusEffect(
    useCallback(() => {
      void refetchTopics();
      if (token) void refetchPrefs();
    }, [refetchTopics, refetchPrefs, token]),
  );

  if (!token) {
    return (
      <Card>
        <View style={{ gap: theme.spacing.md }}>
          <Text variant="bodyStrong">Notifications are not set up</Text>
          <Text variant="caption" color="dim">
            {problem ? PROBLEM[problem] : 'Registering this phone…'}
          </Text>
          {problem === 'denied' ? (
            <Button label="Open Android settings" variant="secondary" size="sm" onPress={() => void Linking.openSettings()} />
          ) : problem === 'failed' ? (
            <Button label="Try again" variant="secondary" size="sm" onPress={() => void registerForPush()} />
          ) : null}
        </View>
      </Card>
    );
  }

  const current = prefs.data;
  const on = current?.reviewsEnabled ?? false;
  const list = topics.data ?? [];
  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        <Toggle
          label="Account alerts"
          detail="An account signed out, flagged by Flow, or needing you rings this phone. Only phones that turn this on get them."
          value={current?.accountAlerts === true}
          disabled={!current}
          onChange={(value) => current && save.mutate({ ...current, accountAlerts: value })}
        />
        <Toggle
          label="Reviews ready"
          detail="A run waiting on this phone rings it — for the topics ticked below."
          value={on}
          disabled={!current}
          onChange={(value) => current && save.mutate({ ...current, reviewsEnabled: value })}
        />
        {on && current ? (
          <>
            {list.map((topic) => (
              <Toggle
                key={topic.key}
                label={topic.label}
                {...(topic.pending > 0 ? { detail: `${topic.pending} waiting` } : {})}
                value={ringsFor(current, topic.label)}
                onChange={(value) => save.mutate(withTopic(current, topic.label, value))}
              />
            ))}
            <Toggle
              label="Other"
              detail="Reviews that name no topic."
              value={current.reviewUncategorised}
              onChange={(value) => save.mutate({ ...current, reviewUncategorised: value })}
            />
            <Text variant="caption" color="faint">
              {list.length === 0
                ? 'No topics yet. Automate a topic on the Ideas page and it appears here.'
                : 'A new topic starts switched off.'}
            </Text>
          </>
        ) : null}
        {prefs.isError || topics.isError || save.isError ? (
          <Text variant="caption" color="failed">
            {getErrorMessage(save.error ?? prefs.error ?? topics.error)}
          </Text>
        ) : null}
      </View>
    </Card>
  );
}
