import { useState } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { Icon, type IconName } from '@/components/primitives';
import { useTheme, withAlpha } from '@/theme';

/**
 * Type to Nova: the field, then the mic (into voice) and Send. While a turn
 * runs Send becomes Stop — never gated.
 */
export function Composer({
  busy,
  onSend,
  onStop,
  onVoice,
  voiceOn,
}: {
  busy: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  onVoice: () => void;
  voiceOn: boolean;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);

  const send = () => {
    const value = text.trim();
    if (!value) return;
    setText('');
    onSend(value);
  };

  return (
    <View
      style={[
        styles.bar,
        { borderColor: focused ? withAlpha(c.signal, 0.6) : c.glass.border, backgroundColor: c.panelRaised, gap: 6 },
        theme.glow(c.ink, 0.4),
      ]}
    >
      <TextInput
        value={text}
        onChangeText={setText}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder="Message Nova…"
        placeholderTextColor={c.textFaint}
        selectionColor={c.signal}
        cursorColor={c.signal}
        multiline
        maxLength={8000}
        style={[styles.input, theme.typography.body, { color: c.text }]}
        accessibilityLabel="Message"
      />
      <RoundButton icon={voiceOn ? 'mic' : 'mic-outline'} label={voiceOn ? 'Open voice' : 'Talk to Nova'} tint={voiceOn ? c.signal : c.textDim} fill={withAlpha(c.text, 0.08)} onPress={onVoice} />
      {busy ? (
        <RoundButton icon="stop" label="Stop Nova" tint={c.onSignal} fill={c.state.failed} onPress={onStop} />
      ) : (
        <RoundButton icon="arrow-up" label="Send" tint={c.onSignal} fill={c.signal} disabled={!text.trim()} onPress={send} />
      )}
    </View>
  );
}

function RoundButton({ icon, label, tint, fill, disabled, onPress }: { icon: IconName; label: string; tint: string; fill: string; disabled?: boolean; onPress: () => void }) {
  'use no memo';
  const [pressed, setPressed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={!!disabled}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      hitSlop={6}
      style={[styles.round, { backgroundColor: fill, opacity: disabled ? 0.45 : pressed ? 0.8 : 1 }, pressed ? styles.pressed : styles.idle]}
    >
      <Icon name={icon} size={17} color={tint} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'flex-end', borderWidth: 1, borderRadius: 26, paddingLeft: 16, paddingRight: 7, paddingVertical: 7 },
  input: { flex: 1, maxHeight: 140, minHeight: 38, paddingVertical: 8 },
  round: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  idle: { transform: [{ scale: 1 }] },
  pressed: { transform: [{ scale: 0.94 }] },
});
