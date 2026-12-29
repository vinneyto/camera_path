export const PLAYBACK_KEY_SIZE = 24;

/** Display centers only; the inputs are sorted authored centers on this rail. */
export function spacePlaybackKeys(
  xs: readonly number[],
  width: number,
): number[] {
  const centers = [...xs];
  if (width <= 0) return centers;

  const size = PLAYBACK_KEY_SIZE;
  for (let first = 0; first < xs.length;) {
    let last = first;
    while (last + 1 < xs.length && xs[last + 1] - xs[last] < size) last++;
    if (last > first) {
      // Share space with the next cluster without shifting isolated keys.
      // Keep at least half a normal hit width between separate clusters.
      const a = xs[first];
      const b = xs[last];
      const left = first === 0 ? 0 : (xs[first - 1] + a + size / 2) / 2;
      const right =
        last === xs.length - 1 ? width : (b + xs[last + 1] - size / 2) / 2;
      const span = Math.min((last - first) * size, right - left);
      const start = Math.max(left, Math.min(right - span, (a + b - span) / 2));
      const step = span / (last - first);
      // Dense runs can't always fit 24px targets. Blend toward an even spread
      // by the same fraction for the whole run, preserving order and capping
      // each nudge at one target width, even for many exactly coincident keys.
      let maxShift = 0;
      for (let i = first; i <= last; i++) {
        maxShift = Math.max(
          maxShift,
          Math.abs(start + (i - first) * step - xs[i]),
        );
      }
      const spread = maxShift > size ? size / maxShift : 1;
      for (let i = first; i <= last; i++) {
        centers[i] = xs[i] + spread * (start + (i - first) * step - xs[i]);
      }
    }
    first = last + 1;
  }
  return centers;
}
