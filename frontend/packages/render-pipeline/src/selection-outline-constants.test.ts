import { expect, it } from "vitest";
import {
  SELECTION_OUTLINE_AA_FRINGE,
  SELECTION_OUTLINE_CSS_RADIUS,
  SELECTION_OUTLINE_TAP_GROUPS,
} from "./selection-outline-constants";

it.each([0.75, 1, 1.25, 1.49, 1.5, 1.75, 2])(
  "integrates two CSS pixels of coverage on straight edges at DPR %s",
  (dpr) => {
    const radius = SELECTION_OUTLINE_CSS_RADIUS * dpr;
    const inside = (x: number, y: number) =>
      x >= 0 && x < 20 && y >= 0 && y < 20;
    const coverage = (x: number, y: number) => {
      if (inside(x, y)) return 0;
      return Math.max(
        0,
        ...SELECTION_OUTLINE_TAP_GROUPS.map(([distance, taps]) =>
          taps.some(([dx, dy]) => inside(x + dx, y + dy))
            ? Math.min(
                1,
                Math.max(0, radius + SELECTION_OUTLINE_AA_FRINGE - distance),
              )
            : 0,
        ),
      );
    };
    // Sum whole pixels and the partially covered AA fringe, in both axes.
    for (const edge of [
      (i: number) => coverage(-i - 1, 10),
      (i: number) => coverage(20 + i, 10),
      (i: number) => coverage(10, -i - 1),
      (i: number) => coverage(10, 20 + i),
    ]) {
      const samples = Array.from({ length: 6 }, (_, index) => edge(index));
      expect(samples.reduce((sum, value) => sum + value, 0) / dpr).toBeCloseTo(
        2,
        10,
      );
      expect(samples[Math.floor(radius)]).toBeCloseTo(radius % 1, 10);
      expect(samples[Math.ceil(radius)]).toBe(0);
    }
    expect(coverage(0, 10)).toBe(0);
  },
);
