import { useEffect, useState } from 'react';
import { View } from 'react-native';

import { Card, Slider, Text } from '@/components/primitives';
import { usePrefsStore } from '@/stores/prefsStore';
import { useTheme } from '@/theme';
import { frameInterval, restyleWidgets, WIDGET_FRAMES } from '@/widgets/task';

/** The loop's length a slider position gives, as a person reads it. */
function describe(widget: 'orb' | 'brain', speed: number): string {
  if (widget === 'orb') {
    const motion = speed < 0.15 ? 'A slow drift' : speed < 0.4 ? 'Calm' : speed < 0.7 ? 'Lively' : 'Energetic';
    return `${motion} · 24 frames a second at every setting`;
  }
  const seconds = (frameInterval(widget, speed) * WIDGET_FRAMES[widget]) / 1000;
  const pace = speed < 0.15 ? 'Very slow' : speed < 0.4 ? 'Slow' : speed < 0.7 ? 'Normal' : 'Fast';
  return `${pace} · one turn every ${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
}

/**
 * How fast the home-screen orb and brain move. The launcher flips the
 * widget's frames on its own timer; this sets that timer, per widget, and
 * redraws them from what they already hold — no network, no re-recording.
 */
export function WidgetSettings() {
  const theme = useTheme();
  const stored = usePrefsStore((s) => s.widgetSpeed);
  const setSpeed = usePrefsStore((s) => s.setWidgetSpeed);
  const [draft, setDraft] = useState(stored);
  useEffect(() => setDraft(stored), [stored]);

  const commit = (widget: 'orb' | 'brain', value: number) => {
    setSpeed(widget, value);
    // After the store has written it: the redraw reads the stored value, as
    // the headless widget task does. The orb's motion is in its frames, so
    // changing it re-records them (`WidgetFrameCapture`) a moment later.
    setTimeout(() => void restyleWidgets(), 300);
  };

  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        {(['orb', 'brain'] as const).map((widget) => (
          <View key={widget} style={{ gap: 2 }}>
            <Text variant="caption" color="dim">
              {widget === 'orb' ? 'Orb widget speed' : 'Brain widget speed'}
            </Text>
            <Slider
              value={draft[widget]}
              accessibilityLabel={widget === 'orb' ? 'Orb widget speed' : 'Brain widget speed'}
              onChange={(value) => setDraft((current) => ({ ...current, [widget]: value }))}
              onCommit={(value) => commit(widget, value)}
            />
            <Text variant="caption" color="faint">
              {describe(widget, draft[widget])}
            </Text>
          </View>
        ))}
        <Text variant="caption" color="faint">
          Add Nova or Nova’s brain from the home screen’s widget list. They move with the app closed; faster uses a little more battery.
        </Text>
      </View>
    </Card>
  );
}
