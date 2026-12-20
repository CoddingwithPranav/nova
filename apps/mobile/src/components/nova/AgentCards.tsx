import type { NovaSaveAnswer, NovaScheduleChoice } from '@homelab/shared';
import { useState, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { Button, Chip, Icon, Input, Text, type IconName } from '@/components/primitives';
import { humanize } from '@/lib/format';
import type { PendingChoice, PendingConfirm, PendingFields, PendingSave } from '@/lib/nova/turn';
import { useTheme, withAlpha } from '@/theme';

/**
 * The four places Nova's agent loop waits for the operator. Every answer is
 * deferred past the press (`setTimeout(…, 0)`): answering unmounts the card,
 * and unmounting a Pressable inside its own press is zivochat's crash.
 */

const later = (run: () => void) => () => setTimeout(run, 0);

function Frame({ icon, title, detail, children }: { icon: IconName; title: string; detail?: string | null; children: ReactNode }) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <View
      style={[
        styles.frame,
        { backgroundColor: withAlpha(c.signal, 0.07), borderColor: c.signalDim, borderRadius: theme.radius.lg, padding: theme.spacing.lg, gap: theme.spacing.md },
      ]}
    >
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        <Icon name={icon} size={18} color={c.signal} />
        <Text variant="bodyStrong" style={styles.flex}>
          {title}
        </Text>
      </View>
      {detail ? (
        <Text variant="caption" color="dim">
          {detail}
        </Text>
      ) : null}
      {children}
    </View>
  );
}

/** A spend gate: this call costs quota or publishes something. */
export function ConfirmCard({ pending, onAnswer }: { pending: PendingConfirm; onAnswer: (approved: boolean) => void }) {
  const theme = useTheme();
  return (
    <Frame icon="shield-checkmark-outline" title={`Run ${humanize(pending.name)}?`} detail={pending.summary}>
      {pending.cost ? (
        <Text variant="caption" color="faint">
          Cost: {pending.cost}
        </Text>
      ) : null}
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        <Button label="Approve" style={styles.flex} onPress={later(() => onAnswer(true))} />
        <Button label="Decline" variant="secondary" style={styles.flex} onPress={later(() => onAnswer(false))} />
      </View>
    </Frame>
  );
}

/** Several tools would do — the operator picks one, and that authorises it once. */
export function ChooseCard({ pending, onAnswer }: { pending: PendingChoice; onAnswer: (toolId: string | null) => void }) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <Frame icon="git-branch-outline" title="Which should Nova use?" detail={pending.purpose}>
      <View style={{ gap: theme.spacing.sm }}>
        {pending.options.map((option) => (
          <Option key={option.toolId} onPress={later(() => onAnswer(option.toolId))}>
            <Text variant="bodyStrong">{option.name}</Text>
            <Text variant="caption" color="dim" numberOfLines={2}>
              {option.description}
            </Text>
            <View style={[styles.row, { gap: theme.spacing.sm, marginTop: 2 }]}>
              {option.cost ? (
                <Text variant="micro" color="faint">
                  {option.cost}
                </Text>
              ) : null}
              {option.health ? (
                <Text variant="micro" style={{ color: c.state.waiting }}>
                  {option.health}
                </Text>
              ) : null}
            </View>
          </Option>
        ))}
      </View>
      <Button label="None of these" variant="ghost" size="sm" onPress={later(() => onAnswer(null))} />
    </Frame>
  );
}

/** Values the lab could not fill on its own — picked from real options, never typed. */
export function FieldsCard({ pending, onAnswer }: { pending: PendingFields; onAnswer: (values: Record<string, string> | null) => void }) {
  const theme = useTheme();
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(pending.fields.map((field) => [field.key, field.options[0]?.value ?? ''])),
  );
  return (
    <Frame icon="options-outline" title="A few choices first" detail={pending.purpose}>
      {pending.fields.map((field) => (
        <View key={field.key} style={{ gap: theme.spacing.xs }}>
          <Text variant="micro" color="dim">
            {`${field.label} · ${humanize(field.toolName)}`.toUpperCase()}
          </Text>
          {field.description ? (
            <Text variant="caption" color="faint">
              {field.description}
            </Text>
          ) : null}
          <View style={{ gap: theme.spacing.xs }}>
            {field.options.map((option) => (
              <Option
                key={option.value}
                selected={values[field.key] === option.value}
                onPress={() => setValues((current) => ({ ...current, [field.key]: option.value }))}
              >
                <Text variant="body" numberOfLines={1}>
                  {option.label}
                </Text>
                {option.detail ? (
                  <Text variant="caption" color="faint" numberOfLines={1}>
                    {option.detail}
                  </Text>
                ) : null}
              </Option>
            ))}
          </View>
        </View>
      ))}
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        <Button label="Continue" style={styles.flex} onPress={later(() => onAnswer(values))} />
        <Button label="Cancel" variant="secondary" style={styles.flex} onPress={later(() => onAnswer(null))} />
      </View>
    </Frame>
  );
}

type Repeat = 'none' | 'DAILY' | 'WEEKLY' | 'INTERVAL';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HOURS = [6, 7, 8, 9, 12, 15, 18, 21];
const INTERVALS = [15, 30, 60, 180, 360, 720];

/** The workflow Nova just ran, offered to keep — with a schedule if wanted. */
export function SaveCard({ pending, onAnswer }: { pending: PendingSave; onAnswer: (save: NovaSaveAnswer | null) => void }) {
  const theme = useTheme();
  const { proposal } = pending;
  const zone = proposal.schedule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [name, setName] = useState(proposal.name);
  const [repeat, setRepeat] = useState<Repeat>(proposal.schedule?.kind ?? 'none');
  const [hour, setHour] = useState(proposal.schedule?.hour ?? 7);
  const [weekday, setWeekday] = useState(proposal.schedule?.weekday ?? 1);
  const [every, setEvery] = useState(proposal.schedule?.intervalMinutes ?? 60);

  const schedule = (): NovaScheduleChoice | null => {
    if (repeat === 'none') return null;
    if (repeat === 'INTERVAL') return { kind: 'INTERVAL', intervalMinutes: every, timezone: zone };
    return { kind: repeat, hour, minute: proposal.schedule?.minute ?? 0, ...(repeat === 'WEEKLY' ? { weekday } : {}), timezone: zone };
  };

  return (
    <Frame
      icon="bookmark-outline"
      title="Keep this as an automation?"
      detail={`${proposal.summary ? `${proposal.summary} · ` : ''}${proposal.nodeCount} step${proposal.nodeCount === 1 ? '' : 's'}. Unsaved, it is deleted in a week.`}
    >
      <Input label="Name" value={name} onChangeText={setName} maxLength={120} />
      <Text variant="micro" color="dim">
        RUN IT ON ITS OWN
      </Text>
      <View style={[styles.wrap, { gap: theme.spacing.xs }]}>
        {(
          [
            ['none', 'Only when I ask'],
            ['DAILY', 'Every day'],
            ['WEEKLY', 'Every week'],
            ['INTERVAL', 'Every…'],
          ] as const
        ).map(([value, label]) => (
          <Chip key={value} label={label} selected={repeat === value} onPress={() => setRepeat(value)} />
        ))}
      </View>
      {repeat === 'WEEKLY' ? (
        <View style={[styles.wrap, { gap: theme.spacing.xs }]}>
          {WEEKDAYS.map((day, index) => (
            <Chip key={day} label={day} selected={weekday === index} onPress={() => setWeekday(index)} />
          ))}
        </View>
      ) : null}
      {repeat === 'DAILY' || repeat === 'WEEKLY' ? (
        <View style={[styles.wrap, { gap: theme.spacing.xs }]}>
          {HOURS.map((h) => (
            <Chip key={h} label={`${String(h).padStart(2, '0')}:00`} selected={hour === h} onPress={() => setHour(h)} />
          ))}
        </View>
      ) : null}
      {repeat === 'INTERVAL' ? (
        <View style={[styles.wrap, { gap: theme.spacing.xs }]}>
          {INTERVALS.map((minutes) => (
            <Chip
              key={minutes}
              label={minutes < 60 ? `${minutes} min` : `${minutes / 60} h`}
              selected={every === minutes}
              onPress={() => setEvery(minutes)}
            />
          ))}
        </View>
      ) : null}
      {repeat !== 'none' ? (
        <Text variant="caption" color="faint">
          Times are in {zone}.
        </Text>
      ) : null}
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        <Button
          label="Save"
          style={styles.flex}
          disabled={!name.trim()}
          onPress={later(() => onAnswer({ name: name.trim(), schedule: schedule() }))}
        />
        <Button label="Discard" variant="secondary" style={styles.flex} onPress={later(() => onAnswer(null))} />
      </View>
    </Frame>
  );
}

function Option({ children, selected, onPress }: { children: ReactNode; selected?: boolean; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const [pressed, setPressed] = useState(false);
  const c = theme.colors;
  const on = !!selected;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[
        styles.option,
        {
          borderRadius: theme.radius.md,
          padding: theme.spacing.md,
          backgroundColor: pressed ? c.panelRaised : c.panel,
          borderColor: on ? c.signal : c.line,
        },
      ]}
    >
      <View style={{ gap: 2 }}>{children}</View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  frame: { borderWidth: 1 },
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  flex: { flex: 1 },
  option: { borderWidth: 1 },
});
