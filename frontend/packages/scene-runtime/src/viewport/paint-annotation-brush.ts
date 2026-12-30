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
  const samples = points.map(([u, v]) => {
    const x = u * cssWidth;
    const y = v * cssHeight;
    if (previous) total += Math.hypot(x - previous.x, y - previous.y);
    previous = { x, y };
    return { x, y, distance: total };
  });
  const taperLength = Math.min(3 * baseWidth, total * 0.33);
  const radii = samples.map(({ distance }, index) => {
    const taper =
      total > baseWidth && taperLength > 0
        ? Math.min(1, distance / taperLength, (total - distance) / taperLength)
        : 1;
    const eased = taper * taper * (3 - 2 * taper);
    return (
      (baseWidth / 2) * Math.max(0.15, widths[index]) * (0.32 + 0.68 * eased)
    );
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
