import { categoryToken } from '@homelab/shared';
import * as lucide from 'lucide-react-native';
import type { ComponentType } from 'react';
import { StyleSheet, View } from 'react-native';
import { SvgXml } from 'react-native-svg';

import { useTheme, withAlpha } from '@/theme';

import { BRAND_MARK_XML } from './brand-marks.generated';

type LucideGlyph = ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;

/**
 * A tool's tile, as the Automation palette draws it: the manifest's lucide
 * glyph in its category's colour on a tint of the same, with the vendor's
 * brand mark in the corner when the tool names one.
 *
 * The one exception to "Ionicons only" (`primitives/Icon.tsx`): a manifest
 * names a *lucide* icon, and the point is that a tool looks the same here as
 * on the canvas. An unknown name falls back to `Box` — a typo in one manifest
 * must not blank the grid. The brand marks are the dashboard's own SVG,
 * rendered to strings by `apps/dashboard/scripts/brand-marks-for-phone.tsx`.
 */
export function ToolIcon({
  icon,
  category,
  brand,
  size = 44,
}: {
  icon: string;
  category: string;
  brand?: string | null;
  size?: number;
}) {
  const theme = useTheme();
  const colour = theme.colors.category[categoryToken(category)];
  const registry = lucide as unknown as Record<string, LucideGlyph | undefined>;
  const Glyph = registry[icon] ?? registry['Box']!;
  const mark = brand ? BRAND_MARK_XML[brand] : undefined;
  const badge = Math.round(size * 0.46);

  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.3),
          backgroundColor: withAlpha(colour, 0.16),
          borderColor: withAlpha(colour, 0.38),
        },
      ]}
    >
      <Glyph size={Math.round(size * 0.5)} color={colour} strokeWidth={1.9} />
      {mark ? (
        <View
          style={[
            styles.badge,
            {
              width: badge,
              height: badge,
              borderRadius: Math.round(badge * 0.32),
              backgroundColor: theme.colors.panelRaised,
              borderColor: theme.colors.line,
              right: -Math.round(badge * 0.28),
              bottom: -Math.round(badge * 0.28),
            },
          ]}
        >
          <SvgXml xml={mark} width={badge * 0.72} height={badge * 0.72} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  tile: { alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  badge: { position: 'absolute', alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
});
