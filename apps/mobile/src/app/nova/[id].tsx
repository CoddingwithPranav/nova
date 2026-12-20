import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, KeyboardAvoidingView, ScrollView, StyleSheet, View } from 'react-native';
import { storedHoldsTurn, type NovaConversationSummary, type NovaMessageDto } from '@homelab/shared';
import { Pressable } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Screen } from '@/components/layout/Screen';
import { ActivitySheet } from '@/components/nova/ActivitySheet';
import { ChooseCard, ConfirmCard, FieldsCard, SaveCard } from '@/components/nova/AgentCards';
import { Bubble } from '@/components/nova/Bubble';
import { Composer } from '@/components/nova/Composer';
import { HistoryDrawer } from '@/components/nova/HistoryDrawer';
import { LiveTurnView } from '@/components/nova/LiveTurnView';
import { ManageSheet } from '@/components/nova/ManageSheet';
import { NovaAvatar } from '@/components/nova/NovaAvatar';
import { Button, EmptyState, Icon, IconButton, Sheet, Text, Toggle } from '@/components/primitives';
import {
  pickNewConversation,
  useActivity,
  useConversation,
  useCreateConversation,
  useLabSettings,
  useNovaSetup,
  useSetAutoApprove,
} from '@/hooks/api/nova';
import { startedRefs } from '@/lib/nova/refs';
import {
  answerChoose,
  answerConfirm,
  answerFields,
  answerSave,
  leaveConversation,
  openConversation,
  sendTurn,
  startVoice,
  stopNova,
} from '@/nova/controller';
import { useNovaStore } from '@/stores/novaStore';
import { useTheme, withAlpha } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

const SUGGESTIONS = [
  { icon: '📰', text: 'What is the news today?' },
  { icon: '📊', text: 'How did my last video do?' },
  { icon: '⚡', text: 'What is running in the lab right now?' },
];

/**
 * One conversation with Nova — a plain reading screen, no orb behind it: Back,
 * the thread's title, New chat and the conversations; the transcript with her
 * agent steps and cards inline; starters while it is empty; the composer.
 */
export default function ConversationScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id, voice, ask } = useLocalSearchParams<{ id: string; voice?: string; ask?: string }>();
  const conversation = useConversation(id);
  const activity = useActivity(id);
  // Narrow selectors: the list re-renders for what it shows, not for every
  // field of the turn.
  const live = useNovaStore((s) => s.turn.live);
  const confirm = useNovaStore((s) => s.turn.confirm);
  const choose = useNovaStore((s) => s.turn.choose);
  const fields = useNovaStore((s) => s.turn.fields);
  const save = useNovaStore((s) => s.turn.save);
  const turnModel = useNovaStore((s) => s.turn.model);
  const voiceOn = useNovaStore((s) => s.voiceOn);
  const notice = useNovaStore((s) => s.notice);
  const [showActivity, setShowActivity] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showChats, setShowChats] = useState(false);
  const [managing, setManaging] = useState<NovaConversationSummary | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const setup = useNovaSetup();
  const create = useCreateConversation();

  // A new chat replaces this one on the stack: Back still goes home.
  async function newChat() {
    if (create.isPending) return;
    setProblem(null);
    const choice = pickNewConversation(setup.accounts.data, setup.models.data);
    if ('problem' in choice) {
      setProblem(choice.problem);
      return;
    }
    try {
      const created = await create.mutateAsync(choice);
      router.replace({ pathname: '/nova/[id]', params: { id: created.id } });
    } catch (error) {
      setProblem(getErrorMessage(error, 'Could not start a conversation.'));
    }
  }
  const list = useRef<FlatList<Shown>>(null);
  const atBottom = useRef(true);

  useEffect(() => {
    if (!id) return;
    openConversation(id);
    return () => leaveConversation(id);
  }, [id]);

  // Opened from a quick ask on the home screen: ask it, once.
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!id || !ask || asked.current === id) return;
    asked.current = id;
    void sendTurn(ask);
  }, [id, ask]);

  // Opened from "Talk": straight into voice.
  useEffect(() => {
    if (!id || voice !== '1') return;
    void startVoice().then(() => router.replace({ pathname: '/nova/voice', params: { id } }));
  }, [id, voice]);

  const messages = useMemo(() => conversation.data?.messages ?? [], [conversation.data]);

  // The moment the stored copy holds a finished turn it is what is shown, in
  // the same render — never a frame with neither. While a turn with a question
  // streams, the stored tail from that question on is hidden (the live copy is
  // the same exchange); an earlier exchange is never cut.
  const liveShown = live && !(live.status !== 'streaming' && storedHoldsTurn(messages, live)) ? live : null;
  const visible = useMemo(() => {
    const cut = liveShown && !liveShown.followUp ? questionIndex(messages, liveShown.user) : messages.length;
    return messages
      .slice(0, cut)
      .filter((message): message is Shown => (message.role === 'user' || message.role === 'assistant') && !!message.content?.trim());
  }, [messages, liveShown]);

  const refs = useMemo(() => startedRefs(messages, live?.calls ?? []), [messages, live?.calls]);
  const busy = live?.status === 'streaming';
  const empty = !conversation.isLoading && visible.length === 0 && !liveShown;

  return (
    <Screen ambient={false}>
      <KeyboardAvoidingView behavior="padding" style={styles.flex} keyboardVerticalOffset={0}>
        <ChatHeader
          title={conversation.data?.title || 'New conversation'}
          model={turnModel ?? conversation.data?.model ?? null}
          starting={create.isPending}
          onNew={() => void newChat()}
          onChats={() => setShowChats(true)}
          onMenu={() => setShowMenu(true)}
        />
        <FlatList
          ref={list}
          style={styles.flex}
          data={visible}
          keyExtractor={(message) => message.id}
          renderItem={({ item }) => <Bubble role={item.role} text={item.content} />}
          contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.lg, flexGrow: 1 }}
          keyboardShouldPersistTaps="handled"
          removeClippedSubviews={false}
          // Follows the conversation only while the reader is at the bottom.
          onScroll={(event) => {
            const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
            atBottom.current = contentSize.height - contentOffset.y - layoutMeasurement.height < 80;
          }}
          scrollEventThrottle={100}
          onContentSizeChange={() => {
            if (atBottom.current) list.current?.scrollToEnd({ animated: false });
          }}
          ListHeaderComponent={
            conversation.isError ? (
              <EmptyState icon="cloud-offline-outline" tone="error" title="Could not open this conversation" message={getErrorMessage(conversation.error)} action="Try again" onAction={() => void conversation.refetch()} />
            ) : null
          }
          ListEmptyComponent={
            empty ? (
              <View style={[styles.empty, { gap: theme.spacing.md }]}>
                <NovaAvatar size={56} />
                <Text variant="title">What should Nova do?</Text>
                <Text variant="caption" color="dim" style={styles.centered}>
                  Ask anything, or start from one below.
                </Text>
              </View>
            ) : null
          }
          ListFooterComponent={
            <View style={{ gap: theme.spacing.lg }}>
              {liveShown ? <LiveTurnView live={liveShown} onRetry={(text) => void sendTurn(text)} /> : null}
              {confirm ? <ConfirmCard pending={confirm} onAnswer={answerConfirm} /> : null}
              {choose ? <ChooseCard pending={choose} onAnswer={answerChoose} /> : null}
              {fields ? <FieldsCard pending={fields} onAnswer={answerFields} /> : null}
              {save ? <SaveCard pending={save} onAnswer={answerSave} /> : null}
              {notice ? (
                <Text variant="caption" color="faint">
                  {notice}
                </Text>
              ) : null}
            </View>
          }
        />
        {empty ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={styles.noGrow} contentContainerStyle={{ paddingHorizontal: theme.spacing.md, gap: 6 }}>
            {SUGGESTIONS.map((suggestion) => (
              <SuggestionChip key={suggestion.text} icon={suggestion.icon} text={suggestion.text} onPress={() => void sendTurn(suggestion.text)} />
            ))}
          </ScrollView>
        ) : null}
        {problem ? (
          <Text variant="caption" color="failed" style={[styles.centered, { paddingHorizontal: theme.spacing.md, paddingTop: theme.spacing.sm }]}>
            {problem}
          </Text>
        ) : null}
        <View style={{ paddingHorizontal: theme.spacing.md, paddingTop: theme.spacing.sm + 2, paddingBottom: Math.max(insets.bottom, theme.spacing.md) + theme.spacing.sm }}>
          <Composer
            busy={busy}
            voiceOn={voiceOn}
            onSend={(text) => void sendTurn(text)}
            onStop={stopNova}
            onVoice={() => {
              if (!id) return;
              if (voiceOn) router.push({ pathname: '/nova/voice', params: { id } });
              else void startVoice().then(() => router.push({ pathname: '/nova/voice', params: { id } }));
            }}
          />
        </View>
      </KeyboardAvoidingView>
      <ActivitySheet visible={showActivity} onClose={() => setShowActivity(false)} refs={refs} activity={activity.data ?? []} />
      <ChatMenu
        visible={showMenu}
        onClose={() => setShowMenu(false)}
        onActivity={() =>
          setTimeout(() => {
            setShowMenu(false);
            setShowActivity(true);
          }, 0)
        }
      />
      <HistoryDrawer
        visible={showChats}
        starting={create.isPending}
        onClose={() => setTimeout(() => setShowChats(false), 0)}
        onNew={() =>
          setTimeout(() => {
            setShowChats(false);
            void newChat();
          }, 0)
        }
        onOpen={(next) =>
          setTimeout(() => {
            setShowChats(false);
            if (next !== id) router.replace({ pathname: '/nova/[id]', params: { id: next } });
          }, 0)
        }
        onManage={(item) => setTimeout(() => setManaging(item), 0)}
      />
      <ManageSheet conversation={managing} onClose={() => setTimeout(() => setManaging(null), 0)} />
    </Screen>
  );
}

/**
 * The chat's header, as the design draws it: a Back pill, the thread's title
 * under Nova's name and model, and New chat beside the conversations. The ⋯
 * holds the rest — what this chat made, and agent mode.
 */
function ChatHeader({
  title,
  model,
  starting,
  onNew,
  onChats,
  onMenu,
}: {
  title: string;
  model: string | null;
  starting: boolean;
  onNew: () => void;
  onChats: () => void;
  onMenu: () => void;
}) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  return (
    <View style={[styles.header, { backgroundColor: withAlpha(c.panel, 0.85), borderBottomColor: c.line, paddingHorizontal: theme.spacing.md }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Back"
        onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
        onPressIn={() => setPressed(true)}
        onPressOut={() => setPressed(false)}
        hitSlop={6}
        style={[styles.back, { backgroundColor: pressed ? c.glass.fillRaised : withAlpha(c.text, 0.08), borderColor: withAlpha(c.text, 0.14) }]}
      >
        <View style={styles.backInner}>
          <Icon name="chevron-back" size={15} color={c.text} />
          <Text variant="caption" style={styles.backLabel}>
            Back
          </Text>
        </View>
      </Pressable>
      <View style={styles.headerTitles}>
        <View style={styles.headerRow}>
          <Text variant="caption" style={styles.headerName}>
            Nova
          </Text>
          {model ? (
            <View style={[styles.modelTag, { backgroundColor: withAlpha(c.signal, 0.18), borderColor: withAlpha(c.signal, 0.35) }]}>
              <Text variant="micro" color="signal" numberOfLines={1} style={styles.modelText}>
                {model}
              </Text>
            </View>
          ) : null}
        </View>
        <Text variant="micro" color="faint" numberOfLines={1}>
          {title}
        </Text>
      </View>
      <View style={styles.headerRow}>
        <IconButton icon="add" label="New chat" tone="raised" size={34} disabled={starting} onPress={onNew} />
        <IconButton icon="list" label="Conversations" tone="raised" size={34} onPress={onChats} />
        <IconButton icon="ellipsis-horizontal" label="More" tone="raised" size={34} onPress={onMenu} />
      </View>
    </View>
  );
}

/** A starter above the composer while the chat is empty. */
function SuggestionChip({ icon, text, onPress }: { icon: string; text: string; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[styles.suggestion, { backgroundColor: withAlpha(c.text, pressed ? 0.12 : 0.05), borderColor: withAlpha(c.text, 0.1) }]}
    >
      <Text variant="caption" color="dim" numberOfLines={1}>
        {icon} {text}
      </Text>
    </Pressable>
  );
}

/**
 * The ⋯ sheet: what this conversation made (Activity), and agent mode.
 *
 * Agent mode: how much Nova may do without asking. The switch is the lab's
 * own `nova.autoApprove` — the header's *Asks first* on the dashboard — so the
 * phone and the browser agree. It covers spending only; a choice between
 * tools or accounts is always asked.
 */
function ChatMenu({ visible, onClose, onActivity }: { visible: boolean; onClose: () => void; onActivity: () => void }) {
  const theme = useTheme();
  const settings = useLabSettings();
  const setAutoApprove = useSetAutoApprove();
  const autoApprove = settings.data?.nova?.autoApprove ?? false;
  return (
    <Sheet visible={visible} title="This chat" onClose={onClose}>
      <Button label="Activity — what Nova made" variant="secondary" leftIcon={<Icon name="pulse-outline" size={18} color={theme.colors.text} />} onPress={onActivity} />
      <Toggle
        label="Asks first"
        detail={
          autoApprove
            ? 'Off: Nova runs tools that spend quota or publish without asking.'
            : 'On: Nova asks before anything that spends quota or publishes.'
        }
        value={!autoApprove}
        disabled={settings.isLoading || setAutoApprove.isPending}
        onChange={(asks) => setAutoApprove.mutate(!asks)}
      />
      <Text variant="caption" color="faint">
        Stopping is never gated. When several tools or accounts would do, Nova always asks which — this switch never answers that for you.
      </Text>
      {setAutoApprove.isError ? (
        <Text variant="caption" color="failed">
          {getErrorMessage(setAutoApprove.error)}
        </Text>
      ) : null}
      <View style={{ height: theme.spacing.sm }} />
    </Sheet>
  );
}

type Shown = NovaMessageDto & { role: 'user' | 'assistant'; content: string };

/** Where the live turn's question sits in the stored messages — the cut — or the end when it is not stored yet. */
function questionIndex(messages: NovaMessageDto[], question: string): number {
  const asked = question.trim();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'user') return (message.content ?? '').trim() === asked ? index : messages.length;
  }
  return messages.length;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  centered: { textAlign: 'center' },
  noGrow: { flexGrow: 0 },
  suggestion: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  backInner: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  backLabel: { fontWeight: '500' },
  headerTitles: { flex: 1, minWidth: 0, alignItems: 'center', gap: 1 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  headerName: { fontWeight: '600' },
  modelTag: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 5, paddingVertical: 1, maxWidth: 120 },
  modelText: { fontSize: 9 },
});
