import { expect, it } from "vitest";
import { SELECTION_OUTLINE_TAP_GROUPS } from "./selection-outline-constants";

it.each([1, 2])("measures a two CSS-pixel outer edge at DPR %s", (dpr) => {
  const taps = SELECTION_OUTLINE_TAP_GROUPS.filter(
    ([minimum]) => minimum <= dpr,
  ).flatMap(([, offsets]) => offsets);
  // A filled rectangle, with device-aligned straight edges. Count the
  // adjacent pixels reached by the same offsets consumed by both shaders.
  const inside = (x: number, y: number) =>
    x >= 0 && x < 20 * dpr && y >= 0 && y < 20 * dpr;
  const outline = (x: number, y: number) =>
    !inside(x, y) && taps.some(([dx, dy]) => inside(x + dx, y + dy));
  let width = 0;
  while (outline(-width - 1, 10 * dpr)) width++;
  expect(width / dpr).toBe(2);
  expect(outline(-width - 1, 10 * dpr)).toBe(false);
  expect(outline(0, 10 * dpr)).toBe(false);
  expect(taps).toContainEqual([1, 0]);
  expect(taps).toContainEqual([2 * dpr, 0]);
  expect(taps).toContainEqual([0, -2 * dpr]);
});
