import type { NovaConversationSummary } from '@homelab/shared';
import type { NovaState } from '@homelab/nova-visual';
import { LinearGradient } from 'expo-linear-gradient';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, StyleSheet, TextInput, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import Animated, { FadeIn, FadeInDown, cancelAnimation, useAnimatedKeyboard, useAnimatedStyle, useSharedValue, withRepeat, withSequence, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ReviewButton } from '@/components/approvals/ReviewButton';
import { Screen } from '@/components/layout/Screen';
import { HistoryDrawer } from '@/components/nova/HistoryDrawer';
import { ManageSheet } from '@/components/nova/ManageSheet';
import { NovaVisual } from '@/components/nova/NovaVisual';
import { Chip, Icon, IconButton, Text, type IconName } from '@/components/primitives';
import { pickNewConversation, useConversations, useCreateConversation, useNovaSetup } from '@/hooks/api/nova';
import { useRunStats } from '@/hooks/api/runs';
import { useSavedApps } from '@/hooks/api/savedApps';
import { fillApps } from '@/lib/apps/cache';
import { homeWords } from '@/lib/nav/home';
import { failedRuns } from '@/lib/nav/tiles';
import { useAuthStore } from '@/stores/authStore';
import { useNovaStore } from '@/stores/novaStore';
import { usePrefsStore } from '@/stores/prefsStore';
import { useTheme, withAlpha } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * Nova's home: the orb, one question, and a way to answer it.
 *
 * Nothing to scroll. Ask by typing into the pill or by the waveform beside it
 * (talk); tap the orb to talk too. Everything else is one tap away: the
 * hamburger opens every screen (`app/drawer.tsx`), the Chats tab on the right
 * edge opens the conversations, newest — the one to continue — first.
 *
 * A home-screen widget lands here as `?talk=1` (start talking) or `?brain=1`
 * (the latest conversation's brain); the drawer's Chats tile as `?chats=1`.
 */
export default function NovaHome() {
  const theme = useTheme();
  const c = theme.colors;
  const user = useAuthStore((s) => s.user);
  const voiceOn = useNovaStore((s) => s.voiceOn);
  const voiceStatus = useNovaStore((s) => s.voiceStatus);
  const conversations = useConversations();
  const setup = useNovaSetup();
  const create = useCreateConversation();
  const stats = useRunStats();
  const [problem, setProblem] = useState<string | null>(null);
  const [managing, setManaging] = useState<NovaConversationSummary | null>(null);
  const [chats, setChats] = useState(false);
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  usePrefetchApps();

  async function start(voice: boolean, ask?: string) {
    // The orb has no spinner of its own: a double tap must not make two conversations.
    if (create.isPending) return;
    setProblem(null);
    const choice = pickNewConversation(setup.accounts.data, setup.models.data);
    if ('problem' in choice) {
      setProblem(choice.problem);
      return;
    }
    try {
      const created = await create.mutateAsync(choice);
      router.push({ pathname: '/nova/[id]', params: { id: created.id, ...(voice ? { voice: '1' } : {}), ...(ask ? { ask } : {}) } });
    } catch (error) {
      setProblem(getErrorMessage(error, 'Could not start a conversation.'));
    }
  }

  const latest = useMemo(() => [...(conversations.data ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0], [conversations.data]);
  const params = useLocalSearchParams<{ talk?: string; brain?: string; chats?: string }>();
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (params.chats === '1') {
      router.setParams({ chats: undefined });
      setChats(true);
      return;
    }
    const ask = params.talk === '1' ? 'talk' : params.brain === '1' ? 'brain' : null;
    if (!ask || handled.current === ask || !setup.accounts.data || !conversations.data) return;
    handled.current = ask;
    router.setParams({ talk: undefined, brain: undefined });
    if (ask === 'talk') {
      if (!voiceOn) void start(true);
      return;
    }
    usePrefsStore.getState().setNovaView('brain');
    if (latest) router.push({ pathname: '/nova/voice', params: { id: latest.id } });
    else void start(false);
    // `start` is a plain function redeclared each render; the ref guards re-entry.
  }, [params.talk, params.brain, params.chats, setup.accounts.data, conversations.data, latest, voiceOn]);

  const orbState: NovaState = voiceOn ? (voiceStatus === 'offline' || voiceStatus === 'idle' ? 'idle' : voiceStatus === 'connecting' ? 'thinking' : voiceStatus) : 'idle';
  const words = homeWords({ voiceOn, status: voiceStatus, name: user?.name, now: new Date() });
  const failed = failedRuns(stats.data);
  const reachable = !conversations.isError;
  const insets = useSafeAreaInsets();
  // The keyboard's real height, frame by frame, on the UI thread. Not
  // KeyboardAvoidingView: edge-to-edge, it added its offset on top of the
  // system's (a gap above the keyboard) and stayed up after it closed. The
  // pill already clears the nav bar, so only the rest of the keyboard lifts it.
  const keyboard = useAnimatedKeyboard();
  const bottom = insets.bottom;
  const lift = useAnimatedStyle(() => ({ paddingBottom: Math.max(0, keyboard.height.value - bottom) }));

  return (
    <Screen ambient="home">
      <Animated.View style={[styles.flex, lift]}>
        <View style={[styles.topBar, { paddingHorizontal: theme.spacing.lg }]}>
          <IconButton icon="grid-outline" label="All of Nova" tone="raised" size={42} onPress={() => router.push('/drawer')} />
          <View style={styles.center}>
            <View style={[styles.status, { backgroundColor: c.glass.fill, borderColor: c.glass.border }]}>
              <View style={[styles.dot, { backgroundColor: reachable ? c.state.completed : c.state.failed }]} />
              <Text variant="micro" color="dim">
                {reachable ? (voiceOn ? 'Nova · voice on' : 'Nova · online') : 'Lab unreachable'}
              </Text>
            </View>
          </View>
          <ReviewButton />
        </View>

        {/* Decoration only: the mic beside the pill is the one way into voice. */}
        <View style={styles.orb} pointerEvents="none">
          <View style={StyleSheet.absoluteFill}>
              <NovaVisual view="orb" state={orbState} level={0} graph={undefined} selected={null} onPick={() => undefined} paused={!focused || chats} />
              {/* The bloom lifts the ground inside the WebView's frame; fade its
                  top and bottom into the screen's ink so the frame has no edge. */}
              <LinearGradient colors={[c.ink, withAlpha(c.ink, 0)]} style={[styles.fade, styles.fadeTop]} />
            <LinearGradient colors={[withAlpha(c.ink, 0), c.ink]} style={[styles.fade, styles.fadeBottom]} />
          </View>
        </View>

        <Animated.View entering={FadeInDown.duration(380)} style={[styles.words, { paddingHorizontal: theme.spacing.xl, gap: theme.spacing.xs }]} pointerEvents="none">
          <Text variant="body" color="dim" style={styles.centered} numberOfLines={1}>
            {words.subtitle}
          </Text>
          <Text variant="display" style={[styles.centered, { fontSize: 32, lineHeight: 38 }]}>
            {words.heading}
          </Text>
        </Animated.View>

        <Animated.View entering={FadeIn.delay(160).duration(300)} style={[styles.chips, { gap: theme.spacing.sm, paddingHorizontal: theme.spacing.lg }]}>
          <Chip icon="stats-chart" label="Performance" onPress={() => router.push('/performance')} />
          <Chip icon="git-network" label={failed > 0 ? `${failed} failed run${failed === 1 ? '' : 's'}` : 'Runs'} {...(failed > 0 ? { swatch: c.state.failed } : {})} onPress={() => router.push('/runs')} />
          <Chip icon="construct" label="Tools" onPress={() => router.push('/tools')} />
        </Animated.View>

        <View style={[styles.bottom, { paddingHorizontal: theme.spacing.lg }]}>
          <PromptBar busy={create.isPending} listening={voiceOn} onAsk={(text) => void start(false, text)} onTalk={() => void start(true)} />
          {problem ? (
            <Text variant="caption" color="failed" style={[styles.centered, { marginTop: theme.spacing.sm }]}>
              {problem}
            </Text>
          ) : null}
        </View>
      </Animated.View>

      <ChatsTab onPress={() => setChats(true)} />

      <HistoryDrawer
        visible={chats}
        starting={create.isPending}
        onClose={() => setTimeout(() => setChats(false), 0)}
        onNew={() =>
          setTimeout(() => {
            setChats(false);
            void start(false);
          }, 0)
        }
        onOpen={(id) =>
          setTimeout(() => {
            setChats(false);
            router.push({ pathname: '/nova/[id]', params: { id } });
          }, 0)
        }
        onManage={(conversation) => setTimeout(() => setManaging(conversation), 0)}
      />
      <ManageSheet conversation={managing} onClose={() => setTimeout(() => setManaging(null), 0)} />
    </Screen>
  );
}

/** Saved mini apps are fetched to the phone in the background, so the first open from the Apps screen is already offline. */
function usePrefetchApps() {
  const apps = useSavedApps();
  useEffect(() => {
    if (apps.data?.length) void fillApps(apps.data.slice(0, 8).map((app) => app.artifactId));
  }, [apps.data]);
}

/**
 * The glass pill, as the design draws it: type into it, and on its right the
 * mic — the one way into voice on this screen — and Send. Send with nothing
 * typed still opens a fresh chat, so the reading-and-typing screen is one tap.
 */
function PromptBar({ busy, listening, onAsk, onTalk }: { busy: boolean; listening: boolean; onAsk: (text: string) => void; onTalk: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const insets = useSafeAreaInsets();
  const send = () => {
    if (busy) return;
    const ask = text.trim();
    setText('');
    onAsk(ask);
  };
  return (
    <View style={{ marginBottom: Math.max(insets.bottom, theme.spacing.md) + theme.spacing.sm }}>
      <Glass lit={focused} style={styles.pill}>
        {text ? null : (
          <View style={styles.placeholder} pointerEvents="none">
            <Text variant="body" style={{ color: c.text }}>
              Type to chat
            </Text>
            <Text variant="body" color="dim">
              or tap mic…
            </Text>
          </View>
        )}
        <TextInput
          value={text}
          onChangeText={setText}
          onSubmitEditing={send}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          selectionColor={c.signal}
          cursorColor={c.signal}
          returnKeyType="send"
          accessibilityLabel="Type to chat with Nova"
          style={[theme.typography.body, styles.pillInput, { color: c.text }]}
        />
        <View style={styles.pillActions}>
          <PillButton icon="mic" label="Talk to Nova" busy={busy} lit={listening} onPress={onTalk} />
          <PillButton icon="arrow-up" label={text.trim() ? 'Send' : 'Open a new chat'} busy={false} signal disabled={busy} onPress={send} />
        </View>
      </Glass>
    </View>
  );
}

/** The pill's glass. */
function Glass({ lit, style, children }: { lit: boolean; style: object; children: ReactNode }) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <View style={[style, { borderColor: lit ? withAlpha(c.text, 0.55) : withAlpha(c.signal, 0.45) }, theme.glow(c.signal, lit ? 0.55 : 0.3)]}>
      <LinearGradient
        colors={[withAlpha(c.signalDim, theme.isDark ? 0.28 : 0.16), withAlpha(c.signal, theme.isDark ? 0.42 : 0.26)]}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 1 }}
        style={[StyleSheet.absoluteFill, styles.glassFill, { backgroundColor: c.glass.fillRaised }]}
      />
      {children}
    </View>
  );
}

/** A round button inside the pill: the mic in clear glass, Send in the signal colour. */
function PillButton({ icon, label, busy, lit, signal, disabled, onPress }: { icon: IconName; label: string; busy: boolean; lit?: boolean; signal?: boolean; disabled?: boolean; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled: busy || !!disabled }}
      disabled={busy || !!disabled}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      hitSlop={4}
      style={[
        styles.pillButton,
        signal
          ? { backgroundColor: withAlpha(c.signal, pressed ? 0.95 : 0.6), borderColor: withAlpha(c.signal, 0.8) }
          : { backgroundColor: withAlpha(c.text, pressed ? 0.26 : 0.14), borderColor: lit ? c.signal : withAlpha(c.text, 0.25) },
        pressed ? styles.micPressed : styles.micIdle,
        { opacity: disabled ? 0.5 : 1 },
      ]}
    >
      {busy ? <ActivityIndicator color={c.text} size="small" /> : <Icon name={icon} size={19} color={signal ? c.onSignal : lit ? c.signal : c.text} />}
    </Pressable>
  );
}

/** The right-edge tab that opens the conversations, as the design's "Chats" handle. */
function ChatsTab({ onPress }: { onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  const pulse = useSharedValue(1);
  useEffect(() => {
    pulse.value = withRepeat(withSequence(withTiming(1.35, { duration: 1000 }), withTiming(1, { duration: 1000 })), -1, false);
    return () => cancelAnimation(pulse);
  }, [pulse]);
  const dot = useAnimatedStyle(() => ({ transform: [{ scale: pulse.value }], opacity: 2 - pulse.value }));
  return (
    <View style={styles.tabSlot} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Open conversations"
        onPress={onPress}
        onPressIn={() => setPressed(true)}
        onPressOut={() => setPressed(false)}
        hitSlop={{ left: 10, top: 6, bottom: 6 }}
        style={[
          styles.tab,
          {
            backgroundColor: pressed ? c.glass.tint : c.glass.fillRaised,
            borderColor: withAlpha(c.signal, 0.4),
            paddingRight: pressed ? 14 : 10,
          },
          theme.glow(c.signal, 0.25),
        ]}
      >
        <View style={styles.tabInner}>
          <Animated.View style={[styles.tabDot, { backgroundColor: c.signal }, dot]} />
          <Icon name="chatbubble-ellipses" size={16} color={c.signal} />
          <Text variant="micro" color="signal" style={styles.tabLabel}>
            CHATS
          </Text>
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center' },
  centered: { textAlign: 'center' },
  topBar: { flexDirection: 'row', alignItems: 'center', paddingTop: 6, paddingBottom: 4, zIndex: 2 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: 1 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  orb: { flex: 1, minHeight: 180 },
  fade: { position: 'absolute', left: 0, right: 0, height: 90 },
  fadeTop: { top: 0 },
  fadeBottom: { bottom: 0 },
  words: { alignItems: 'center', paddingBottom: 14 },
  chips: { flexDirection: 'row', justifyContent: 'center', flexWrap: 'wrap', paddingBottom: 18 },
  bottom: {},
  pill: { height: 64, borderRadius: 32, borderWidth: 1, flexDirection: 'row', alignItems: 'center', paddingLeft: 24, paddingRight: 11 },
  glassFill: { borderRadius: 32, overflow: 'hidden' },
  placeholder: { position: 'absolute', left: 24, top: 0, bottom: 0, flexDirection: 'row', alignItems: 'center', gap: 5 },
  pillInput: { flex: 1, height: '100%', paddingVertical: 0, paddingRight: 8 },
  pillActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pillButton: { width: 42, height: 42, borderRadius: 21, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  micIdle: { transform: [{ scale: 1 }] },
  micPressed: { transform: [{ scale: 0.94 }] },
  tabSlot: { position: 'absolute', right: 0, top: '44%' },
  tab: { borderTopLeftRadius: 20, borderBottomLeftRadius: 20, borderWidth: 1, borderRightWidth: 0, paddingVertical: 12, paddingLeft: 11 },
  tabInner: { alignItems: 'center', gap: 6 },
  tabDot: { width: 7, height: 7, borderRadius: 4 },
  tabLabel: { letterSpacing: 2, fontSize: 9 },
});
