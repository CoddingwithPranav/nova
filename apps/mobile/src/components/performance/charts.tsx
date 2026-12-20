import { channelGrowthLines, growthLines, niceTicks, PLATFORMS, type ChannelPerformance, type GrowthMetric, type PlatformTotals, type SocialPlatform } from '@homelab/shared';
import { useMemo, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Line, Path, Rect, Text as SvgText } from 'react-native-svg';

import { Text } from '@/components/primitives';
import { compactNumber } from '@/lib/format';
import { useTheme } from '@/theme';

/**
 * Growth over the period, one line per platform in its brand colour — brand
 * colours are identities and deliberately not themeable (`PLATFORMS`); the
 * grid and labels are theme tokens. Lines come from shared `growthLines`, so
 * the phone and the dashboard draw the same numbers.
 */
export function GrowthChart({
  platforms,
  metric,
  cumulative,
  height = 180,
}: {
  platforms: PlatformTotals[];
  metric: GrowthMetric;
  cumulative: boolean;
  height?: number;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const [width, setWidth] = useState(0);
  const visible = useMemo(() => new Set<SocialPlatform>(platforms.map((row) => row.platform)), [platforms]);
  const lines = useMemo(() => growthLines(platforms, visible, metric, cumulative), [platforms, visible, metric, cumulative]);

  const days = Math.max(0, ...lines.map((line) => line.values.length));
  const max = Math.max(0, ...lines.flatMap((line) => line.values.map((value) => value ?? 0)));
  const ticks = niceTicks(max);
  const top = Math.max(max, ticks[ticks.length - 1] ?? 0, 1);
  const left = 34;
  const bottom = 16;
  const plotW = Math.max(0, width - left - 4);
  const plotH = height - bottom - 6;
  const x = (index: number) => left + (days <= 1 ? plotW / 2 : (index / (days - 1)) * plotW);
  const y = (value: number) => 6 + plotH - (value / top) * plotH;

  const onLayout = (event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width);

  if (!days || max === 0) {
    return (
      <View style={[styles.empty, { height, borderColor: c.line, borderRadius: theme.radius.md }]} onLayout={onLayout}>
        <Text variant="caption" color="faint">
          Nothing recorded in this period yet.
        </Text>
      </View>
    );
  }

  return (
    <View onLayout={onLayout} style={{ height }}>
      {width > 0 ? (
        <Svg width={width} height={height}>
          {ticks.map((tick) => (
            <Line key={`g${tick}`} x1={left} x2={width - 4} y1={y(tick)} y2={y(tick)} stroke={c.line} strokeWidth={1} strokeDasharray="3,5" />
          ))}
          {ticks.map((tick) => (
            <SvgText key={`t${tick}`} x={left - 6} y={y(tick) + 4} fill={c.textFaint} fontSize={10} textAnchor="end">
              {compactNumber(tick)}
            </SvgText>
          ))}
          <Line x1={left} x2={width - 4} y1={y(0)} y2={y(0)} stroke={c.lineBright} strokeWidth={1} />
          {lines.map((line) => {
            let d = '';
            line.values.forEach((value, index) => {
              if (value === null) return;
              d += `${d ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
            });
            return <Path key={line.platform} d={d} stroke={PLATFORMS[line.platform].color} strokeWidth={2.2} fill="none" strokeLinejoin="round" strokeLinecap="round" />;
          })}
          <SvgText x={left} y={height - 2} fill={c.textFaint} fontSize={10}>
            {days} days ago
          </SvgText>
          <SvgText x={width - 4} y={height - 2} fill={c.textFaint} fontSize={10} textAnchor="end">
            today
          </SvgText>
        </Svg>
      ) : null}
    </View>
  );
}

/** A distinct colour per channel, cycling — not the platform's brand colour, which several channels on the same platform would share and make indistinguishable on one chart. */
export const CHANNEL_COLORS = ['#4DC3FF', '#FF5C5C', '#5CDB6B', '#FFB84D', '#9D6DFF', '#F4E04D', '#FF6FB5', '#2DD4BF'];

/**
 * Growth over the period, one line per *channel* — every connected YouTube
 * channel and Facebook Page compared directly, not folded into their
 * platform's one aggregate line (`GrowthChart`, above).
 */
export function ChannelGrowthChart({
  channels,
  metric,
  cumulative,
  height = 180,
}: {
  channels: ChannelPerformance[];
  metric: GrowthMetric;
  cumulative: boolean;
  height?: number;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const [width, setWidth] = useState(0);
  const lines = useMemo(() => channelGrowthLines(channels, metric, cumulative), [channels, metric, cumulative]);
  const colorOf = (credentialId: string) => CHANNEL_COLORS[channels.findIndex((ch) => ch.credentialId === credentialId) % CHANNEL_COLORS.length]!;

  const days = Math.max(0, ...lines.map((line) => line.values.length));
  const max = Math.max(0, ...lines.flatMap((line) => line.values.map((value) => value ?? 0)));
  const ticks = niceTicks(max);
  const top = Math.max(max, ticks[ticks.length - 1] ?? 0, 1);
  const left = 34;
  const bottom = 16;
  const plotW = Math.max(0, width - left - 4);
  const plotH = height - bottom - 6;
  const x = (index: number) => left + (days <= 1 ? plotW / 2 : (index / (days - 1)) * plotW);
  const y = (value: number) => 6 + plotH - (value / top) * plotH;

  const onLayout = (event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width);

  if (!days || max === 0) {
    return (
      <View style={[styles.empty, { height, borderColor: c.line, borderRadius: theme.radius.md }]} onLayout={onLayout}>
        <Text variant="caption" color="faint">
          Nothing recorded in this period yet.
        </Text>
      </View>
    );
  }

  return (
    <View onLayout={onLayout} style={{ height }}>
      {width > 0 ? (
        <Svg width={width} height={height}>
          {ticks.map((tick) => (
            <Line key={`g${tick}`} x1={left} x2={width - 4} y1={y(tick)} y2={y(tick)} stroke={c.line} strokeWidth={1} strokeDasharray="3,5" />
          ))}
          {ticks.map((tick) => (
            <SvgText key={`t${tick}`} x={left - 6} y={y(tick) + 4} fill={c.textFaint} fontSize={10} textAnchor="end">
              {compactNumber(tick)}
            </SvgText>
          ))}
          <Line x1={left} x2={width - 4} y1={y(0)} y2={y(0)} stroke={c.lineBright} strokeWidth={1} />
          {lines.map((line) => {
            let d = '';
            line.values.forEach((value, index) => {
              if (value === null) return;
              d += `${d ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
            });
            return <Path key={line.credentialId} d={d} stroke={colorOf(line.credentialId)} strokeWidth={2} fill="none" strokeLinejoin="round" strokeLinecap="round" />;
          })}
          <SvgText x={left} y={height - 2} fill={c.textFaint} fontSize={10}>
            {days} days ago
          </SvgText>
          <SvgText x={width - 4} y={height - 2} fill={c.textFaint} fontSize={10} textAnchor="end">
            today
          </SvgText>
        </Svg>
      ) : null}
    </View>
  );
}

/** A platform tile's little bar chart of daily views. */
export function Sparkbars({ values, color, width = 90, height = 28 }: { values: number[]; color: string; width?: number; height?: number }) {
  const max = Math.max(1, ...values);
  const step = values.length ? width / values.length : width;
  return (
    <Svg width={width} height={height}>
      {values.map((value, index) => {
        const h = Math.max(1, (value / max) * height);
        return <Rect key={index} x={index * step} y={height - h} width={Math.max(1, step - 1)} height={h} fill={color} opacity={0.85} rx={1} />;
      })}
    </Svg>
  );
}

const styles = StyleSheet.create({
  empty: { borderWidth: 1, borderStyle: 'dashed', alignItems: 'center', justifyContent: 'center' },
});
