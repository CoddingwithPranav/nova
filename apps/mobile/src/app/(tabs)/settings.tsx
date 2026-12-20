import { DEFAULT_THEME_ID, THEMES, type Theme as LabTheme } from '@homelab/shared';
import Constants from 'expo-constants';
import { router } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { voiceSupported } from '@modules/audio-route';
import { signOut } from '@/api/auth';
import { queryClient } from '@/api/queryClient';
import { Header } from '@/components/layout/Header';
import { OnDeviceVoice } from '@/components/settings/OnDeviceVoice';
import { ReviewNotifications } from '@/components/settings/ReviewNotifications';
import { WidgetSettings } from '@/components/settings/WidgetSettings';
import { Screen } from '@/components/layout/Screen';
import { Card, ConfirmModal, Icon, Text, Toggle } from '@/components/primitives';
import { useLabSettings, useSetAutoApprove, useSetAutoApproveSafe } from '@/hooks/api/nova';
import { unregisterPush } from '@/lib/push';
import { isVoiceOn, stopVoice } from '@/nova/controller';
import { useAuthStore } from '@/stores/authStore';
import { usePrefsStore } from '@/stores/prefsStore';
import { SYSTEM_CHOICE, useTheme, useThemeChoice } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';
import { clearSession } from '@/utils/secureStorage';

export default function SettingsScreen() {
  const theme = useTheme();
  const { choice, labThemeId, choose } = useThemeChoice();
  const server = useAuthStore((s) => s.server);
  const user = useAuthStore((s) => s.user);
  const settings = useLabSettings();
  const setAutoApprove = useSetAutoApprove();
  const setAutoApproveSafe = useSetAutoApproveSafe();
  const preferBluetooth = usePrefsStore((s) => s.preferBluetooth);
  const setPreferBluetooth = usePrefsStore((s) => s.setPreferBluetooth);
  const [leaving, setLeaving] = useState(false);
  const autoApprove = settings.data?.nova?.autoApprove ?? false;
  // A server a release behind has no such field; it is on by default there too.
  const autoApproveSafe = settings.data?.nova?.autoApproveSafe ?? true;

  /**
   * Navigate first, then clear: the screen must unmount before `user` goes
   * null under it (zivochat's sign-out rule).
   */
  function confirmSignOut() {
    const { server: base, token } = useAuthStore.getState();
    setTimeout(() => {
      setLeaving(false);
      if (isVoiceOn()) stopVoice();
      router.replace('/connect');
      setTimeout(() => {
        if (base && token) void unregisterPush(base, token).finally(() => signOut(base, token));
        void clearSession();
        queryClient.clear();
        useAuthStore.getState().logout();
      }, 0);
    }, 0);
  }

  return (
    <Screen>
      <Header back menu title="Settings" large />
      <ScrollView
        contentContainerStyle={{
          padding: theme.spacing.lg,
          gap: theme.spacing.xl,
          paddingBottom: theme.spacing['3xl'],
        }}
      >
        <Section title="Appearance">
          <Text variant="caption" color="dim">
            The lab’s themes — the one you pick here is the dashboard’s too. System follows this
            phone’s dark and light mode instead.
          </Text>
          <View style={[styles.grid, { gap: theme.spacing.sm }]}>
            <SystemSwatch
              selected={choice === SYSTEM_CHOICE}
              onPress={() => choose(SYSTEM_CHOICE)}
            />
            {THEMES.map((lab) => (
              <ThemeSwatch
                key={lab.id}
                lab={lab}
                selected={choice !== SYSTEM_CHOICE && (labThemeId ?? DEFAULT_THEME_ID) === lab.id}
                onPress={() => choose(lab.id)}
              />
            ))}
          </View>
        </Section>

        <Section title="Agent mode">
          <Card>
            <View style={{ gap: theme.spacing.md }}>
              <Toggle
                label="Asks first"
                detail={
                  autoApprove
                    ? 'Nova runs spending tools without asking.'
                    : 'Nova asks before anything that spends quota or publishes.'
                }
                value={!autoApprove}
                disabled={settings.isLoading || setAutoApprove.isPending}
                onChange={(asks) => setAutoApprove.mutate(!asks)}
              />
              {!autoApprove ? (
                <Toggle
                  label="Run harmless tools without asking"
                  detail={
                    autoApproveSafe
                      ? 'Weather, time, search, answers and the local image and speech tools just run. Anything that publishes, sends or spends still asks.'
                      : 'Every tool asks first.'
                  }
                  value={autoApproveSafe}
                  disabled={settings.isLoading || setAutoApproveSafe.isPending}
                  onChange={(on) => setAutoApproveSafe.mutate(on)}
                />
              ) : null}
            </View>
          </Card>
          {settings.isError ? (
            <Text variant="caption" color="failed">
              {getErrorMessage(settings.error)}
            </Text>
          ) : null}
        </Section>

        <Section title="Notifications">
          <ReviewNotifications />
        </Section>

        <Section title="Voice">
          <OnDeviceVoice settings={settings.data} />
        </Section>

        <Section title="Widgets">
          <WidgetSettings />
        </Section>

        <Section title="Listening">
          <Card>
            <View style={{ gap: theme.spacing.md }}>
              <Toggle
                label="Prefer Bluetooth"
                detail="Move Nova onto earbuds or a headset the moment they connect."
                value={preferBluetooth}
                onChange={setPreferBluetooth}
              />
              <Text variant="caption" color="faint">
                {voiceSupported
                  ? 'Voice keeps listening with the screen locked — a notification shows while the microphone is open. One press of the headset button stops Nova mid-sentence.'
                  : 'Voice needs the Android app build; it is not available in Expo Go.'}
              </Text>
            </View>
          </Card>
        </Section>

        <Section title="Lab">
          <Card>
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="bodyStrong">{user?.name || user?.email}</Text>
              <Text variant="caption" color="dim">
                {user?.email}
              </Text>
              <Text variant="caption" color="faint" selectable>
                {server}
              </Text>
            </View>
          </Card>
          <Card onPress={() => setLeaving(true)} accessibilityLabel="Sign out">
            <View style={[styles.row, { gap: theme.spacing.sm }]}>
              <Icon name="log-out-outline" size={18} color={theme.colors.state.failed} />
              <Text color="failed">Sign out</Text>
            </View>
          </Card>
        </Section>

        <Text variant="micro" color="faint" style={styles.center}>
          NOVA {Constants.expoConfig?.version ?? ''}
        </Text>
      </ScrollView>

      <ConfirmModal
        visible={leaving}
        title="Sign out?"
        message="Voice stops and this phone forgets the session. Your lab and conversations stay as they are."
        confirmLabel="Sign out"
        destructive
        icon="log-out-outline"
        onConfirm={confirmSignOut}
        onCancel={() => setTimeout(() => setLeaving(false), 0)}
      />
    </Screen>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text variant="micro" color="dim">
        {title.toUpperCase()}
      </Text>
      {children}
    </View>
  );
}

/**
 * A theme drawn in its own colours — the one place a screen shows colours that
 * are not the current theme's, because that is what choosing one needs.
 */
function ThemeSwatch({
  lab,
  selected,
  onPress,
}: {
  lab: LabTheme;
  selected: boolean;
  onPress: () => void;
}) {
  'use no memo';
  const theme = useTheme();
  const t = lab.tokens;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={`${lab.name} theme`}
      onPress={onPress}
      style={styles.swatchWrap}
    >
      <View style={{ gap: 6 }}>
        <View
          style={[
            styles.swatch,
            {
              backgroundColor: t.ink,
              borderColor: selected ? theme.colors.signal : t.line,
              borderWidth: selected ? 2 : 1,
              borderRadius: theme.radius.md,
            },
          ]}
        >
          <View style={[styles.panel, { backgroundColor: t.panel, borderColor: t.line }]}>
            <View style={[styles.lineShort, { backgroundColor: t.text }]} />
            <View style={[styles.lineLong, { backgroundColor: t['text-dim'] }]} />
          </View>
          <View style={[styles.row, { gap: 3 }]}>
            <View style={[styles.dot, { backgroundColor: t.signal }]} />
            <View style={[styles.dot, { backgroundColor: t['state-completed'] }]} />
            <View style={[styles.dot, { backgroundColor: t['state-failed'] }]} />
            <View style={[styles.dot, { backgroundColor: t['state-waiting'] }]} />
          </View>
          {selected ? (
            <View style={[styles.check, { backgroundColor: theme.colors.signal }]}>
              <Icon name="checkmark" size={12} color={theme.colors.onSignal} />
            </View>
          ) : null}
        </View>
        <Text variant="micro" color={selected ? 'text' : 'dim'} numberOfLines={1}>
          {lab.name}
        </Text>
      </View>
    </Pressable>
  );
}

function SystemSwatch({ selected, onPress }: { selected: boolean; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel="Follow the system theme"
      onPress={onPress}
      style={styles.swatchWrap}
    >
      <View style={{ gap: 6 }}>
        <View
          style={[
            styles.swatch,
            styles.centerBox,
            {
              backgroundColor: c.panel,
              borderColor: selected ? c.signal : c.line,
              borderWidth: selected ? 2 : 1,
              borderRadius: theme.radius.md,
            },
          ]}
        >
          <Icon name="contrast-outline" size={26} color={c.signal} />
        </View>
        <Text variant="micro" color={selected ? 'text' : 'dim'}>
          System
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  row: { flexDirection: 'row', alignItems: 'center' },
  center: { textAlign: 'center' },
  centerBox: { alignItems: 'center', justifyContent: 'center' },
  swatchWrap: { width: '31%', flexGrow: 1 },
  swatch: { height: 84, padding: 8, gap: 8, justifyContent: 'space-between' },
  panel: { borderWidth: 1, borderRadius: 6, padding: 6, gap: 4 },
  lineShort: { height: 4, width: '50%', borderRadius: 2 },
  lineLong: { height: 3, width: '80%', borderRadius: 2, opacity: 0.8 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  check: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
