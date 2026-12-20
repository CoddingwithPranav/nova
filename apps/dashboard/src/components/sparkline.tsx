/**
 * A sampled trace, drawn the way an instrument draws one: no axes, no grid,
 * just the signal. Rendered as an SVG path so it stays crisp at any size.
 */
export function Sparkline({
  values,
  color,
  height = 22,
  width = 96,
}: {
  values: number[];
  color: string;
  height?: number;
  width?: number;
}) {
  if (values.length < 2) {
    return <div style={{ height, width }} aria-hidden />;
  }

  const step = width / (values.length - 1);
  const points = values.map((value, index) => {
    const y = height - (Math.min(100, Math.max(0, value)) / 100) * (height - 2) - 1;
    return `${(index * step).toFixed(2)},${y.toFixed(2)}`;
  });

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden role="img">
      <polyline
        points={points.join(' ')}
        fill="none"
        stroke={color}
        strokeWidth="1.25"
        strokeLinejoin="round"
        strokeLinecap="round"
        opacity="0.9"
      />
    </svg>
  );
}
