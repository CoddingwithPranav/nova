import { forwardRef, useState } from 'react';
import { StyleSheet, TextInput, View, type TextInputProps, type ViewStyle } from 'react-native';

import { useTheme } from '@/theme';

import { Text } from './Text';

export interface InputProps extends TextInputProps {
  label?: string;
  hint?: string;
  error?: string | null;
  containerStyle?: ViewStyle;
}

/** A labelled text field; the border lights in the signal colour while focused. */
export const Input = forwardRef<TextInput, InputProps>(function Input(
  { label, hint, error, containerStyle, style, onFocus, onBlur, ...rest },
  ref,
) {
  const theme = useTheme();
  const [focused, setFocused] = useState(false);
  const c = theme.colors;
  return (
    <View style={[{ gap: 6 }, containerStyle]}>
      {label ? (
        <Text variant="micro" color="dim">
          {label.toUpperCase()}
        </Text>
      ) : null}
      <TextInput
        ref={ref}
        placeholderTextColor={c.textFaint}
        selectionColor={c.signal}
        cursorColor={c.signal}
        onFocus={(event) => {
          setFocused(true);
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          onBlur?.(event);
        }}
        style={[
          styles.input,
          theme.typography.body,
          {
            color: c.text,
            backgroundColor: focused ? c.glass.fillRaised : c.glass.fill,
            borderColor: error ? c.state.failed : focused ? c.signal : c.glass.border,
            borderRadius: theme.radius.lg,
            paddingHorizontal: theme.spacing.md,
          },
          style,
        ]}
        {...rest}
      />
      {error ? (
        <Text variant="caption" color="failed">
          {error}
        </Text>
      ) : hint ? (
        <Text variant="caption" color="faint">
          {hint}
        </Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({ input: { minHeight: 50, borderWidth: 1 } });
