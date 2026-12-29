/** Match the API's tolerance at the clock endpoint, then sample the exact endpoint. */
export function timelineIntervalEnd(
  start: number,
  length: number,
  duration: number,
) {
  const end = start + length;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(length) ||
    start < 0 ||
    !Number.isFinite(end) ||
    end <= start ||
    end - duration > Math.max(Number.MIN_VALUE, duration * Number.EPSILON)
  )
    return undefined;
  const clamped = Math.min(end, duration);
  return clamped > start ? clamped : undefined;
}
