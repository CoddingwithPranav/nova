import { LinearGradient } from 'expo-linear-gradient';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { AudioRoute, RouteKind } from '@modules/audio-route';
import { Ambient } from '@/components/layout/Ambient';
import { ChooseCard, ConfirmCard, FieldsCard, SaveCard } from '@/components/nova/AgentCards';
import { ActivitySheet } from '@/components/nova/ActivitySheet';
import { NeuronSheet } from '@/components/nova/NeuronSheet';
import { ResultPeek } from '@/components/nova/ResultPeek';
import { NovaVisual } from '@/components/nova/NovaVisual';
import { StepRow } from '@/components/nova/StepRow';
import {
  Button,
  Chip,
  Icon,
  IconButton,
  Sheet,
  Text,
  Toggle,
  type IconName,
} from '@/components/primitives';
import { useActivity, useBrainGraph, useConversation } from '@/hooks/api/nova';
import { startedRefs } from '@/lib/nova/refs';
import { collapseCalls } from '@/lib/nova/turn';
import {
  answerChoose,
  answerConfirm,
  answerFields,
  answerSave,
  openConversation,
  pickRoute,
  refreshRoutes,
  setMicMuted,
  setSpeechMuted,
  startVoice,
  stopNova,
  stopVoice,
} from '@/nova/controller';
import { homeWords } from '@/lib/nav/home';
import { useAuthStore } from '@/stores/authStore';
import { useNovaStore } from '@/stores/novaStore';
import { usePrefsStore } from '@/stores/prefsStore';
import { useTheme, withAlpha } from '@/theme';

const ROUTE_ICONS: Record<RouteKind, IconName> = {
  bluetooth: 'bluetooth',
  wired: 'headset',
  speaker: 'volume-high',
  earpiece: 'phone-portrait-outline',
  other: 'radio-outline',
};

/**
 * Talking to Nova, laid out as the home screen is: the orb, the greeting with
 * what voice is doing, the big line ("I’m listening."), then what she heard
 * and what she is saying. Under it the mic switch, Stop while she answers, and
 * where she is heard; ⋯ holds the rest — orb or brain, muting her, results,
 * typing instead.
 *
 * Voice belongs to this screen: leaving it (Back, typing instead, or the
 * system back) ends voice. Locking the phone does not leave it, so the
 * microphone stays open with its notification; the headset's button stops her
 * mid-sentence; she never hears herself — the microphone is shut from the
 * question until her last word, plus an echo tail. A card (spend, choose,
 * fields, save) still appears here: the turn waits on it. The orb shrinks for
 * it, kept mounted so the WebView is not rebuilt every time Nova asks.
 */
export default function VoiceScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams<{ id: string }>();
  const c = theme.colors;
  const user = useAuthStore((s) => s.user);
  const voiceOn = useNovaStore((s) => s.voiceOn);
  const status = useNovaStore((s) => s.voiceStatus);
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const level = useNovaStore((s) => s.level);
  const heard = useNovaStore((s) => s.heard);
  const said = useNovaStore((s) => s.said);
  const standby = useNovaStore((s) => s.standby);
  const turn = useNovaStore((s) => s.turn);
  const notice = useNovaStore((s) => s.notice);
  const routes = useNovaStore((s) => s.routes);
  const micMuted = useNovaStore((s) => s.micMuted);
  const [picking, setPicking] = useState(false);
  const [options, setOptions] = useState(false);
  const [neuron, setNeuron] = useState<string | null>(null);
  const [showResults, setShowResults] = useState(false);
  const view = usePrefsStore((s) => s.novaView);
  const graph = useBrainGraph();

  const { height: screenHeight } = useWindowDimensions();
  const fullScene = Math.round(screenHeight * 0.42);
  const sceneHeight = useSharedValue(fullScene);

  useEffect(() => {
    if (id) openConversation(id);
  }, [id]);

  // Leaving the screen ends voice: it is not a mode that follows you around.
  useEffect(
    () => () => {
      if (useNovaStore.getState().voiceOn) stopVoice();
    },
    [],
  );

  const live = turn.live;
  const conversation = useConversation(id);
  const activity = useActivity(id);
  const refs = useMemo(() => startedRefs(conversation.data?.messages ?? [], live?.calls ?? []), [conversation.data, live?.calls]);
  // On standby the orb idles: she hears, but is not listening *to* anyone.
  const mode =
    status === 'listening' && standby
      ? 'idle'
      : status === 'listening'
        ? 'listening'
        : status === 'speaking'
          ? 'speaking'
          : turn.mode === 'working'
            ? 'working'
            : status === 'thinking'
              ? 'thinking'
              : 'idle';
  const busy = status === 'speaking' || status === 'thinking' || live?.status === 'streaming';
  const active = routes.find((route) => route.active);
  const card = turn.confirm || turn.choose || turn.fields || turn.save;
  const rows = collapseCalls(live?.calls ?? []).slice(-3);
  const words = (live?.text || said).replace(/[*_`#]/g, '');
  const home = homeWords({ voiceOn, status, name: user?.name, now: new Date() });
  const heading = !voiceOn ? 'Voice is off.' : micMuted ? 'Your mic is off.' : standby && status === 'listening' ? 'On standby.' : home.heading;

  useEffect(() => {
    sceneHeight.value = withTiming(card ? 140 : fullScene, { duration: 260 });
  }, [card, fullScene, sceneHeight]);
  const sceneStyle = useAnimatedStyle(() => ({ height: sceneHeight.value }));

  const leave = () => (router.canGoBack() ? router.back() : router.replace({ pathname: '/nova/[id]', params: { id: id ?? '' } }));

  return (
    <View style={[styles.root, { backgroundColor: c.ink, paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, theme.spacing.md) + theme.spacing.sm }]}>
      <Ambient variant="home" />
      <View style={[styles.top, { paddingHorizontal: theme.spacing.lg }]}>
        <IconButton icon="chevron-back" label="Leave voice" tone="raised" size={42} onPress={leave} />
        <View style={styles.center}>
          <View style={[styles.statusPill, { backgroundColor: c.glass.fill, borderColor: c.glass.border }]}>
            <View style={[styles.lamp, { backgroundColor: voiceOn && status !== 'offline' ? c.state.completed : c.textFaint }]} />
            <Text variant="micro" color="dim" numberOfLines={1}>
              {voiceOn ? 'Nova · voice on' : 'Nova · voice off'}
            </Text>
          </View>
        </View>
        <IconButton icon="ellipsis-horizontal" label="Voice options" tone="raised" size={42} onPress={() => setOptions(true)} />
      </View>

      <Animated.View style={[styles.visual, sceneStyle]}>
        <NovaVisual view={view} state={mode} level={level} graph={graph.data} selected={neuron} onPick={setNeuron} paused={!focused} />
        {/* The WebView's frame has a ground of its own; fade its edges into the screen's ink. */}
        <LinearGradient pointerEvents="none" colors={[c.ink, withAlpha(c.ink, 0)]} style={[styles.fade, styles.fadeTop]} />
        <LinearGradient pointerEvents="none" colors={[withAlpha(c.ink, 0), c.ink]} style={[styles.fade, styles.fadeBottom]} />
      </Animated.View>

      <ScrollView style={styles.flex} contentContainerStyle={[styles.middle, { paddingHorizontal: theme.spacing.xl, gap: theme.spacing.md }]}>
        <View style={{ alignItems: 'center', gap: theme.spacing.xs }}>
          <Text variant="body" color="dim" style={styles.centered} numberOfLines={1}>
            {home.subtitle}
          </Text>
          <Text variant="display" style={[styles.centered, { fontSize: 32, lineHeight: 38 }]}>
            {heading}
          </Text>
        </View>
        {heard ? (
          <Text variant="body" color="dim" style={styles.centered} numberOfLines={3}>
            “{heard}”
          </Text>
        ) : null}
        {rows.length ? (
          <View style={{ alignSelf: 'stretch', gap: theme.spacing.sm }}>
            {rows.map((row) => (
              <StepRow key={row.call.callId} row={row} now={Date.now()} />
            ))}
          </View>
        ) : null}
        {/* Her reply as it streams, and then as she said it. */}
        {words ? (
          <Text variant="body" style={[styles.centered, { color: c.text }]} numberOfLines={card ? 3 : 8}>
            {words}
          </Text>
        ) : null}
        {live?.status === 'error' ? (
          <Text variant="caption" color="failed" style={styles.centered}>
            {live.error}
          </Text>
        ) : null}
        <View style={{ alignSelf: 'stretch' }}>
          {turn.confirm ? <ConfirmCard pending={turn.confirm} onAnswer={answerConfirm} /> : null}
          {turn.choose ? <ChooseCard pending={turn.choose} onAnswer={answerChoose} /> : null}
          {turn.fields ? <FieldsCard pending={turn.fields} onAnswer={answerFields} /> : null}
          {turn.save ? <SaveCard pending={turn.save} onAnswer={answerSave} /> : null}
        </View>
        {notice ? (
          <Text variant="caption" color="faint" style={styles.centered}>
            {notice}
          </Text>
        ) : null}
        <View style={{ alignSelf: 'stretch' }}>
          <ResultPeek latest={refs[0]} />
        </View>
      </ScrollView>

      <View style={[styles.chips, { gap: theme.spacing.sm, paddingHorizontal: theme.spacing.lg }]}>
        {voiceOn ? (
          <>
            <Chip icon={micMuted ? 'mic-off' : 'mic'} label={micMuted ? 'Mic off' : 'Mic on'} {...(micMuted ? { swatch: c.state.failed } : {})} onPress={() => setMicMuted(!micMuted)} />
            {busy ? <Chip icon="stop" label="Stop" swatch={c.state.failed} onPress={stopNova} /> : null}
            <Chip
              icon={ROUTE_ICONS[active?.kind ?? 'other']}
              label={active ? active.name : 'Audio'}
              onPress={() => {
                refreshRoutes();
                setPicking(true);
              }}
            />
          </>
        ) : (
          <Chip icon="mic" label="Start voice" onPress={() => void startVoice()} />
        )}
      </View>

      <VoiceOptions
        visible={options}
        route={active}
        onClose={() => setOptions(false)}
        onRoute={() =>
          setTimeout(() => {
            setOptions(false);
            refreshRoutes();
            setPicking(true);
          }, 0)
        }
        onResults={() =>
          setTimeout(() => {
            setOptions(false);
            setShowResults(true);
          }, 0)
        }
        onType={() =>
          setTimeout(() => {
            setOptions(false);
            leave();
          }, 0)
        }
      />
      <RoutePicker visible={picking} routes={routes} onClose={() => setPicking(false)} />
      <NeuronSheet id={neuron} onSelect={setNeuron} onClose={() => setTimeout(() => setNeuron(null), 0)} />
      <ActivitySheet visible={showResults} onClose={() => setShowResults(false)} refs={refs} activity={activity.data ?? []} />
    </View>
  );
}

/** The ⋯ sheet: orb or brain, muting her, where she is heard, what she made, typing instead. */
function VoiceOptions({
  visible,
  route,
  onClose,
  onRoute,
  onResults,
  onType,
}: {
  visible: boolean;
  route: AudioRoute | undefined;
  onClose: () => void;
  onRoute: () => void;
  onResults: () => void;
  onType: () => void;
}) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const view = usePrefsStore((s) => s.novaView);
  const setView = usePrefsStore((s) => s.setNovaView);
  const speechMuted = useNovaStore((s) => s.speechMuted);
  const voiceOn = useNovaStore((s) => s.voiceOn);
  return (
    <Sheet visible={visible} title="Voice" onClose={onClose}>
      <View style={[styles.viewSwitch, { backgroundColor: c.glass.fill, borderColor: c.glass.border, borderRadius: theme.radius.pill }]}>
        {(['orb', 'brain'] as const).map((option) => (
          <Pressable
            key={option}
            accessibilityRole="button"
            accessibilityState={{ selected: view === option }}
            accessibilityLabel={option === 'orb' ? 'Show the orb' : 'Show the brain'}
            onPress={() => setView(option)}
            style={[styles.viewOption, { backgroundColor: view === option ? c.signal : 'transparent', borderRadius: theme.radius.pill }]}
          >
            <Text variant="caption" color={view === option ? 'onSignal' : 'dim'}>
              {option === 'orb' ? 'Orb' : 'Brain'}
            </Text>
          </Pressable>
        ))}
      </View>
      {voiceOn ? <Toggle label="Mute Nova" detail="She still hears you; her replies show here instead." value={speechMuted} onChange={setSpeechMuted} /> : null}
      <Button
        label={route ? `Audio: ${route.name}` : 'Audio: automatic'}
        variant="secondary"
        leftIcon={<Icon name={ROUTE_ICONS[route?.kind ?? 'other']} size={18} color={c.text} />}
        onPress={onRoute}
      />
      <Button label="Results — what Nova made" variant="secondary" leftIcon={<Icon name="albums-outline" size={18} color={c.text} />} onPress={onResults} />
      <Button label="Type instead" variant="ghost" leftIcon={<Icon name="keypad-outline" size={18} color={c.text} />} onPress={onType} />
      <View style={{ height: theme.spacing.sm }} />
    </Sheet>
  );
}

/** Where Nova is heard and where she hears you — the same device, a call route. */
function RoutePicker({
  visible,
  routes,
  onClose,
}: {
  visible: boolean;
  routes: AudioRoute[];
  onClose: () => void;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const preferBluetooth = usePrefsStore((s) => s.preferBluetooth);
  const setPreferBluetooth = usePrefsStore((s) => s.setPreferBluetooth);
  const pick = (id: string | null) =>
    setTimeout(() => {
      pickRoute(id);
      onClose();
    }, 0);
  return (
    <Sheet visible={visible} title="Audio" onClose={onClose}>
      {routes.length === 0 ? (
        <Text color="dim">
          No audio devices reported. Pair earbuds in Android’s Bluetooth settings, then come back.
        </Text>
      ) : null}
      {routes.map((route) => (
        <Button
          key={route.id}
          label={`${route.name}${route.active ? '  ✓' : ''}`}
          variant={route.active ? 'primary' : 'secondary'}
          leftIcon={
            <Icon
              name={ROUTE_ICONS[route.kind]}
              size={18}
              color={route.active ? c.onSignal : c.text}
            />
          }
          onPress={() => pick(route.id)}
        />
      ))}
      <Button label="Let Android choose" variant="ghost" onPress={() => pick(null)} />
      <Toggle
        label="Prefer Bluetooth"
        detail="Move Nova onto a headset the moment one connects."
        value={preferBluetooth}
        onChange={setPreferBluetooth}
      />
      <View style={{ height: theme.spacing.sm }} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center' },
  centered: { textAlign: 'center' },
  top: { flexDirection: 'row', alignItems: 'center', paddingTop: 6, paddingBottom: 4, zIndex: 2 },
  statusPill: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: 1 },
  lamp: { width: 7, height: 7, borderRadius: 4 },
  visual: { alignSelf: 'stretch', overflow: 'hidden' },
  fade: { position: 'absolute', left: 0, right: 0, height: 70 },
  fadeTop: { top: 0 },
  fadeBottom: { bottom: 0 },
  middle: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 8 },
  chips: { flexDirection: 'row', justifyContent: 'center', flexWrap: 'wrap', paddingTop: 12 },
  viewSwitch: { alignSelf: 'center', flexDirection: 'row', borderWidth: 1, padding: 3 },
  viewOption: { paddingHorizontal: 22, height: 32, justifyContent: 'center' },
});
