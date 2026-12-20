import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { BlurView } from 'expo-blur';
import { LinearGradient } from 'expo-linear-gradient';
import { Pressable } from 'react-native-gesture-handler';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';

import { Icon, Sheet, Text } from '@/components/primitives';
import { useTheme } from '@/theme';

import { ArtifactImage, ArtifactVideo } from './ArtifactMedia';

/**
 * A small "before"/"after" pair for a reel-inspired idea: the downloaded
 * source clip and the video it inspired, each a poster-sized thumb that
 * opens a `Sheet` to actually play it — the full-width inline player this
 * replaced on the idea screen crowded out everything else when both the
 * source and the finished clip are shown together (operator's call).
 */
export function ReelThumb({
  id,
  label,
  size = 96,
  onPress,
}: {
  id: string;
  label: string;
  size?: number;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Play ${label}`} onPress={onPress}>
      <View style={{ gap: theme.spacing.xs }}>
        <View style={{ width: size, height: size * (16 / 9), borderRadius: theme.radius.md, overflow: 'hidden' }}>
          <ArtifactImage id={id} poster fit="cover" style={StyleSheet.absoluteFill} />
          <View style={[StyleSheet.absoluteFill, styles.playBadgeLayer]}>
            <View style={[styles.playBadge, { backgroundColor: theme.colors.scrim }]}>
              <Icon name="play" size={16} color="#FFFFFF" />
            </View>
          </View>
        </View>
        <Text variant="micro" color="faint">{label}</Text>
      </View>
    </Pressable>
  );
}

export function ReelVideoPopup({ id, label, onClose }: { id: string | null; label: string; onClose: () => void }) {
  return (
    <Sheet visible={id !== null} title={label} onClose={onClose} scroll={false}>
      {id ? <ArtifactVideo id={id} autoPlay style={{ width: '100%', aspectRatio: 9 / 16, borderRadius: 12 }} /> : null}
    </Sheet>
  );
}

/**
 * Standing in for the "after" thumb while its video is still being made: a
 * glassy, animated panel — a blurred tint with a diagonal shine sweeping
 * across it on a loop — reading a live completion percentage rather than a
 * bare spinner, since a reel's video is several minutes of character-sheet,
 * scene-by-scene Flow renders and a stitch, worth more than "please wait."
 */
export function GeneratingGlass({ percent, label, size = 96 }: { percent: number; label: string; size?: number }) {
  const theme = useTheme();
  const sweep = useSharedValue(-1);
  useEffect(() => {
    sweep.value = withRepeat(withTiming(1, { duration: 1800, easing: Easing.inOut(Easing.ease) }), -1, false);
  }, [sweep]);
  const width = size * (16 / 9);
  const sweepStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: sweep.value * width }],
  }));
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <View style={{ width: size, height: width, borderRadius: theme.radius.md, overflow: 'hidden' }}>
        <BlurView intensity={30} tint="dark" style={StyleSheet.absoluteFill} />
        <View style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.panelRaised, opacity: 0.4 }]} />
        <Animated.View style={[StyleSheet.absoluteFill, { width: width * 0.6 }, sweepStyle]}>
          <LinearGradient
            colors={['transparent', 'rgba(255,255,255,0.35)', 'transparent']}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 0.3 }}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
        <View style={[StyleSheet.absoluteFill, styles.centered]}>
          <Text variant="bodyStrong" style={{ color: '#FFFFFF' }}>{percent}%</Text>
        </View>
      </View>
      <Text variant="micro" color="faint">{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  playBadgeLayer: { alignItems: 'center', justifyContent: 'center' },
  playBadge: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  centered: { alignItems: 'center', justifyContent: 'center' },
});
