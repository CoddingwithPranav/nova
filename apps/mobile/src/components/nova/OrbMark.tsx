import Svg, { Circle, Defs, LinearGradient, Polygon, Stop } from 'react-native-svg';

import { useTheme } from '@/theme';

/**
 * Nova's mark — the N of three folds and five nodes, from the app icon — in the
 * theme's own colours.
 *
 * It used to be the one component with literal colours (a brand is an
 * identity), and that is what made the phone "always blue": the mark sat on
 * every screen in cyan and violet whatever the theme. The shape is the
 * identity; the colours now come from the theme — its signal and its three
 * telemetry traces, the palette's most distinct hues — so it belongs to
 * whichever look the lab is wearing. `id`s are per-size so two marks on one
 * screen never share a gradient.
 */
export function OrbMark({ size = 64 }: { size?: number }) {
  const { colors: c } = useTheme();
  const key = `m${size}`;
  return (
    <Svg width={size} height={size} viewBox="130 140 252 232" accessibilityLabel="Nova">
      <Defs>
        <LinearGradient id={`${key}a`} x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor={c.signal} />
          <Stop offset="1" stopColor={c.trace.gpu} />
        </LinearGradient>
        <LinearGradient id={`${key}b`} x1="0" y1="1" x2="1" y2="0">
          <Stop offset="0" stopColor={c.trace.memory} />
          <Stop offset="1" stopColor={c.signal} />
        </LinearGradient>
        <LinearGradient id={`${key}c`} x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor={c.trace.gpu} />
          <Stop offset="1" stopColor={c.trace.cpu} />
        </LinearGradient>
      </Defs>
      <Polygon points="150,340 185,355 185,185 150,170" fill={`url(#${key}b)`} />
      <Polygon points="150,170 185,185 362,342 327,327" fill={`url(#${key}a)`} />
      <Polygon points="327,327 362,342 362,172 327,157" fill={`url(#${key}c)`} />
      <Node x={167} y={177} r={14} ring={c.signal} core={c.signal} ink={c.ink} />
      <Node x={167} y={347} r={14} ring={c.trace.memory} core={c.trace.memory} ink={c.ink} />
      <Node x={256} y={256} r={18} ring={c.signal} core={c.text} ink={c.ink} />
      <Node x={344} y={164} r={14} ring={c.trace.cpu} core={c.trace.cpu} ink={c.ink} />
      <Node x={344} y={334} r={14} ring={c.trace.gpu} core={c.trace.gpu} ink={c.ink} />
    </Svg>
  );
}

function Node({ x, y, r, ring, core, ink }: { x: number; y: number; r: number; ring: string; core: string; ink: string }) {
  return (
    <>
      <Circle cx={x} cy={y} r={r} fill={ink} stroke={ring} strokeWidth={5} />
      <Circle cx={x} cy={y} r={r * 0.38} fill={core} />
    </>
  );
}
