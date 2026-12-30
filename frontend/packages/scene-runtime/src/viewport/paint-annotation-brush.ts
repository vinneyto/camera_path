export function paintAnnotationBrush(
  context: CanvasRenderingContext2D,
  cssWidth: number,
  cssHeight: number,
  points: readonly [number, number][],
  widths: readonly number[],
  baseWidth: number,
) {
  let total = 0;
  let previous: { x: number; y: number } | undefined;
  const raw = points.map(([u, v], index) => {
    const x = u * cssWidth;
    const y = v * cssHeight;
    if (previous) total += Math.hypot(x - previous.x, y - previous.y);
    previous = { x, y };
    return { x, y, distance: total, width: widths[index] };
  });
  const taperLength =
    total > baseWidth ? Math.min(3 * baseWidth, total * 0.33) : 0;
  // Sample the taper by arc length, even when no pointer events landed
  // inside it. In particular, two widely separated points need a full-width
  // interior between the two narrow end caps.
  const boundaries =
    taperLength > 0
      ? [0.25, 0.5, 0.75, 1].map((fraction) => fraction * taperLength)
      : [];
  const breaks = [
    ...boundaries,
    ...boundaries
      .slice()
      .reverse()
      .map((d) => total - d),
  ];
  const samples: typeof raw = [];
  let nextBreak = 0;
  for (const [index, end] of raw.entries()) {
    const start = raw[index - 1];
    if (start) {
      while (nextBreak < breaks.length && breaks[nextBreak] < end.distance) {
        const distance = breaks[nextBreak++];
        if (distance <= start.distance) continue;
        const t = (distance - start.distance) / (end.distance - start.distance);
        samples.push({
          x: start.x + (end.x - start.x) * t,
          y: start.y + (end.y - start.y) * t,
          distance,
          width: start.width + (end.width - start.width) * t,
        });
      }
    }
    samples.push(end);
  }
  const radii = samples.map(({ distance, width }) => {
    const taper =
      taperLength > 0
        ? Math.min(1, distance / taperLength, (total - distance) / taperLength)
        : 1;
    const eased = taper * taper * (3 - 2 * taper);
    return (baseWidth / 2) * Math.max(0.15, width) * (0.32 + 0.68 * eased);
  });

  // One fill makes the tapered segments and round joins a single shape.
  context.beginPath();
  for (const [index, { x, y }] of samples.entries()) {
    const radius = radii[index];
    context.moveTo(x + radius, y);
    context.arc(x, y, radius, 0, Math.PI * 2);

    const next = samples[index + 1];
    if (!next) continue;
    const dx = next.x - x;
    const dy = next.y - y;
    const length = Math.hypot(dx, dy);
    if (!length) continue;
    const nx = -dy / length;
    const ny = dx / length;
    const nextRadius = radii[index + 1];
    context.moveTo(x + nx * radius, y + ny * radius);
    context.lineTo(x - nx * radius, y - ny * radius);
    context.lineTo(next.x - nx * nextRadius, next.y - ny * nextRadius);
    context.lineTo(next.x + nx * nextRadius, next.y + ny * nextRadius);
  }
  context.fill();
}
