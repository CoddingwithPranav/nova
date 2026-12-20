import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { Button, Icon, Input, Sheet, Text } from '@/components/primitives';
import type { Choice } from '@/lib/tools/form';
import { useTheme } from '@/theme';

/**
 * A list to choose from, in a sheet — the phone's `<select>`, searchable
 * select and multi-select in one. Search appears once the list is long enough
 * to need it; `allowCustom` commits what was typed when nothing matches.
 */
export function SelectSheet({
  visible,
  title,
  choices,
  value,
  multiple,
  max,
  allowCustom,
  loading,
  notice,
  onChoose,
  onClose,
}: {
  visible: boolean;
  title: string;
  choices: Choice[];
  /** A string, or for `multiple` an array of them. */
  value: string | string[] | undefined;
  multiple?: boolean;
  max?: number;
  allowCustom?: boolean;
  loading?: boolean;
  notice?: string;
  onChoose: (value: string | string[] | undefined) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [q, setQ] = useState('');
  const chosen = useMemo(() => new Set(Array.isArray(value) ? value : value ? [value] : []), [value]);
  const needle = q.trim().toLowerCase();
  const shown = needle
    ? choices.filter((choice) => `${choice.label} ${choice.value} ${choice.detail ?? ''}`.toLowerCase().includes(needle))
    : choices;
  const searchable = choices.length > 8 || allowCustom;

  const pick = (choice: string) => {
    if (!multiple) {
      onChoose(choice);
      setTimeout(onClose, 0);
      return;
    }
    const next = new Set(chosen);
    if (next.has(choice)) next.delete(choice);
    else if (max === undefined || next.size < max) next.add(choice);
    onChoose(next.size ? [...next] : undefined);
  };

  return (
    <Sheet visible={visible} title={title} onClose={onClose}>
      {searchable ? (
        <Input value={q} onChangeText={setQ} placeholder={allowCustom ? 'Search or type your own' : 'Search'} autoCapitalize="none" autoCorrect={false} />
      ) : null}
      {notice ? (
        <Text variant="caption" color="faint">
          {notice}
        </Text>
      ) : null}
      {loading && !choices.length ? <Text color="faint">Loading options…</Text> : null}
      {!loading && !shown.length && !allowCustom ? <Text color="faint">Nothing matches.</Text> : null}
      {allowCustom && needle && !choices.some((choice) => choice.value.toLowerCase() === needle) ? (
        <Button label={`Use “${q.trim()}”`} variant="secondary" onPress={() => pick(q.trim())} />
      ) : null}
      <View style={{ gap: 2 }}>
        {shown.slice(0, 300).map((choice) => (
          <Row key={choice.value} choice={choice} on={chosen.has(choice.value)} multiple={!!multiple} onPress={() => pick(choice.value)} />
        ))}
      </View>
      {multiple ? <Button label={chosen.size ? `Done · ${chosen.size} chosen` : 'Done'} onPress={() => setTimeout(onClose, 0)} /> : null}
      <View style={{ height: theme.spacing.sm }} />
    </Sheet>
  );
}

function Row({ choice, on, multiple, onPress }: { choice: Choice; on: boolean; multiple: boolean; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      accessibilityLabel={choice.label}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[styles.row, { gap: theme.spacing.md, padding: theme.spacing.md, borderRadius: theme.radius.md, backgroundColor: on ? c.panelRaised : pressed ? c.panelRaised : 'transparent' }]}
    >
      <View style={[styles.row, styles.flex, { gap: theme.spacing.md }]}>
        <Icon
          name={multiple ? (on ? 'checkbox' : 'square-outline') : on ? 'radio-button-on' : 'radio-button-off'}
          size={20}
          color={on ? c.signal : c.textFaint}
        />
        <View style={styles.flex}>
          <Text numberOfLines={2}>{choice.label}</Text>
          {choice.detail ? (
            <Text variant="micro" color="faint" numberOfLines={1}>
              {choice.detail}
            </Text>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1 },
});
