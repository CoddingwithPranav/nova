'use no memo';

import { PLATFORMS, type SocialPlatform } from '@homelab/shared';
import { FlexWidget, SvgWidget, TextWidget } from 'react-native-android-widget';

import type { ThemeColors } from '@/theme/tokens';

import { compact, sparklineSvg } from './draw';
import type { WidgetData } from './data';

/**
 * The Performance widget: one tap target that opens the app where it matters
 * (`homelab://performance`), in the phone's own theme.
 *
 * Colours are the theme's tokens as hex; the library wants the `#…` type.
 */

type Hex = `#${string}`;
const hex = (value: string) => value as Hex;

/** The orb and the brain are native, animated widgets (`modules/nova-widgets`). */
export const WIDGET_NAMES = { performance: 'NovaPerformance' } as const;

function ago(iso: string | null): string {
  if (!iso) return 'not yet read';
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function Shell({ colors, uri, label, children }: { colors: ThemeColors; uri: string; label: string; children: React.ReactNode }) {
  return (
    <FlexWidget
      clickAction="OPEN_URI"
      clickActionData={{ uri }}
      accessibilityLabel={label}
      style={{
        height: 'match_parent',
        width: 'match_parent',
        backgroundColor: hex(colors.panel),
        borderRadius: 24,
        borderWidth: 1,
        borderColor: hex(colors.line),
        padding: 12,
      }}
    >
      {children}
    </FlexWidget>
  );
}

function SignedOut({ colors }: { colors: ThemeColors }) {
  return (
    <Shell colors={colors} uri="homelab://connect" label="Sign in to Nova">
      <TextWidget text="Sign in to your lab" style={{ fontSize: 14, color: hex(colors.textDim) }} />
    </Shell>
  );
}

/** Performance: the week's views, its shape, and the platforms under it. */
export function PerformanceWidget({ colors, data, width }: { colors: ThemeColors; data: WidgetData; width: number }) {
  if (!data.signedIn) return <SignedOut colors={colors} />;
  const perf = data.performance;
  const change = perf?.change ?? null;
  const drawW = Math.max(120, width - 24);
  return (
    <Shell colors={colors} uri="homelab://performance" label="Performance this week">
      <FlexWidget style={{ height: 'match_parent', width: 'match_parent', flexDirection: 'column' }}>
        <FlexWidget style={{ width: 'match_parent', flexDirection: 'row', justifyContent: 'space-between' }}>
          <TextWidget text="Views · 7 days" style={{ fontSize: 12, color: hex(colors.textDim) }} />
          <TextWidget text={ago(data.at)} style={{ fontSize: 10, color: hex(colors.textFaint) }} />
        </FlexWidget>
        {perf ? (
          // A column, not a fragment: the widget tree builder calls every
          // element's type, and a fragment's is a symbol.
          <FlexWidget style={{ width: 'match_parent', flexDirection: 'column' }}>
            <FlexWidget style={{ flexDirection: 'row', alignItems: 'flex-end', marginTop: 2 }}>
              <TextWidget text={compact(perf.views)} style={{ fontSize: 26, color: hex(colors.text), fontWeight: '700' }} />
              {change !== null ? (
                <TextWidget
                  text={`  ${change >= 0 ? '▲' : '▼'} ${Math.round(Math.abs(change) * 100)}%`}
                  style={{ fontSize: 12, color: hex(change >= 0 ? colors.state.completed : colors.state.failed), marginBottom: 4 }}
                />
              ) : null}
            </FlexWidget>
            <SvgWidget svg={sparklineSvg(colors, perf.daily, drawW, 40)} style={{ width: drawW, height: 40, marginTop: 2 }} />
            <FlexWidget style={{ flexDirection: 'row', marginTop: 4 }}>
              {perf.platforms.slice(0, 4).map((entry) => (
                <TextWidget
                  key={entry.platform}
                  text={`${PLATFORMS[entry.platform as SocialPlatform]?.label ?? entry.platform} ${compact(entry.views)}   `}
                  style={{ fontSize: 11, color: hex(colors.textDim) }}
                />
              ))}
            </FlexWidget>
          </FlexWidget>
        ) : (
          <TextWidget text="No numbers yet" style={{ fontSize: 12, color: hex(colors.textDim), marginTop: 8 }} />
        )}
      </FlexWidget>
    </Shell>
  );
}
