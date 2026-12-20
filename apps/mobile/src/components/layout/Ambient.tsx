import { memo } from 'react';
import { StyleSheet, View } from 'react-native';
import Svg, { Defs, RadialGradient, Rect, Stop } from 'react-native-svg';

import { useTheme } from '@/theme';

/**
 * The light behind every screen: a wash of the signal colour from the top,
 * and a horizon rising from the bottom edge. A static SVG — drawn once,
 * never animated — so the glass surfaces above it have something to show
 * through without a blur pass or a per-frame cost.
 *
 * `home` is the orb screens' — a strong horizon only. The orb draws its own
 * glow: its WebView's frame is opaque (the bloom pass writes one), so a glow
 * painted behind it here would end in a hard edge at the WebView's bounds.
 * `page` is every other screen's: a soft wash from the top, a faint horizon.
 */
export const Ambient = memo(function Ambient({ variant = 'page' }: { variant?: 'home' | 'page' }) {
  const theme = useTheme();
  const c = theme.colors;
  const k = theme.isDark ? 1 : 0.45;
  const home = variant === 'home';
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Svg width="100%" height="100%" preserveAspectRatio="none" viewBox="0 0 100 200">
        <Defs>
          <RadialGradient id="wash" cx="52%" cy="0%" rx="80%" ry="30%">
            <Stop offset="0" stopColor={c.signal} stopOpacity={0.16 * k} />
            <Stop offset="0.35" stopColor={c.signalDim} stopOpacity={0.08 * k} />
            <Stop offset="0.7" stopColor={c.signalDim} stopOpacity={0.04 * k} />
            <Stop offset="1" stopColor={c.ink} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id="horizon" cx="50%" cy="100%" rx="80%" ry={home ? '30%' : '16%'}>
            <Stop offset="0" stopColor={c.signal} stopOpacity={(home ? 0.55 : 0.14) * k} />
            <Stop offset="0.3" stopColor={c.signalDim} stopOpacity={(home ? 0.32 : 0.08) * k} />
            <Stop offset="0.6" stopColor={c.signalDim} stopOpacity={(home ? 0.12 : 0.03) * k} />
            <Stop offset="1" stopColor={c.ink} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        {home ? null : <Rect x="0" y="0" width="100" height="200" fill="url(#wash)" />}
        <Rect x="0" y="0" width="100" height="200" fill="url(#horizon)" />
      </Svg>
    </View>
  );
});
